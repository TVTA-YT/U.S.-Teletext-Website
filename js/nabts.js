/*! nabts.js — NABTS (.t33) stream decoder and NAPLPS page renderer/animator for the browser.
 * JavaScript port of pages/nabts.py from AssunaYuuki's Teletext Rescue, itself a port of decode-orc
 * (orc/plugins/stages/nabts_sink). Licence: GPL-3.0-or-later (inherited from decode-orc).
 * See https://github.com/decode-orc/decode-orc
 */
((globalScope, createLibrary) => {
    if (typeof module === 'object' && module.exports) {
        const loadDecoderFonts = () => {
            try { return require('./naplps-decoder-fonts.js'); } catch { return {}; }
        };
        module.exports = createLibrary(require('./naplps-font.js'), loadDecoderFonts);
    } else {
        globalScope.NABTS = createLibrary(globalScope.NAPLPS_FONT, () => globalScope.NAPLPS_DECODER_FONTS || {});
    }
})(typeof self !== 'undefined' ? self : globalThis, (FONT, loadDecoderFonts) => {
    'use strict';


    // * * * Python compatible headers * * *
    // * Python's % (result has the sign of the divisor)
    const pythonMod = (value, divisor) => {
        const remainder = value % divisor;
        return remainder < 0 ? remainder + divisor : remainder;
    };

    // * Python's round(): halves go to the even neighbor. */
    const roundHalfEven = (value) => {
        const whole = Math.floor(value), fraction = value - whole;
        if (fraction > 0.5) return whole + 1;
        if (fraction < 0.5) return whole;
        return whole % 2 === 0 ? whole : whole + 1;
    };

    // How many 1 bits a number has (used to measure Hamming distances between bytes)
    const countSetBits = (value) => {
        let count = 0;

        // Add the lowest bit, then shift right (>>> fills with zeros) until nothing is left
        while (value) { count += value & 1; value >>>= 1; }
        return count;
    };

    // * value >> bits, safe for addresses wider than 32 bits
    const shiftRight = (value, bits) => Math.floor(value / 2 ** bits);
    const toHex = (value, digits) => value.toString(16).toUpperCase().padStart(digits, '0');

    // Correctly rounded hypot (as Python's math.hypot). V8's Math.hypot can be 1 ulp off, which is enough to move a dash boundary on a textured line. sqrt, then one exact residual correction
    const splitDouble = (value) => {
        const scaled = 134217729 * value, high = scaled - (scaled - value);
        return [high, value - high];
    };

    // a × b as [rounded product, the rounding error], together exact
    const exactProduct = (a, b) => {
        const product = a * b, [aHigh, aLow] = splitDouble(a), [bHigh, bLow] = splitDouble(b);
        return [product, ((aHigh * bHigh - product) + aHigh * bLow + aLow * bHigh) + aLow * bLow];
    };

    // The length of the vector (dx, dy), i.e. √(dx² + dy²), rounded exactly like Python
    const hypot = (dx, dy) => {
        dx = Math.abs(dx); dy = Math.abs(dy);
        if (!Number.isFinite(dx) || !Number.isFinite(dy)) return Math.hypot(dx, dy);
        if (dx === 0) return dy;
        if (dy === 0) return dx;
        const [dxSquared, dxSquaredError] = exactProduct(dx, dx), [dySquared, dySquaredError] = exactProduct(dy, dy);
        const sumHigh = dxSquared + dySquared, carry = sumHigh - dxSquared;
        const sumLow = (dxSquared - (sumHigh - carry)) + (dySquared - carry) + dxSquaredError + dySquaredError;
        const root = Math.sqrt(sumHigh), [rootSquared, rootSquaredError] = exactProduct(root, root);
        const residual = ((sumHigh - rootSquared) - rootSquaredError) + sumLow;
        return root + residual / (2 * root);
    };

    // * * * Hamming 8/4 and parity * * *
    const HAMMING_CODEWORDS = [
        0x15, 0x02, 0x49, 0x5E,
        0x64, 0x73, 0x38, 0x2F,
        0xD0, 0xC7, 0x8C, 0x9B,
        0xA1, 0xB6, 0xFD, 0xEA
    ];

    // ^ Decoded nibble, or -1 if uncorrectable
    const HAMMING_VALUE = new Int8Array(256).fill(-1);   // decoded nibble, or -1 if uncorrectable

    // ^ 1 if the byte needed no correction
    const HAMMING_CLEAN = new Uint8Array(256);           // 1 if the byte needed no correction

    // ^ 1 if the byte has an odd number of 1 bits
    const ODD_PARITY = new Uint8Array(256);

    for (let byte = 0; byte < 256; byte++) {
        for (let nibble = 0; nibble < 16; nibble++) {
            const distance = countSetBits(byte ^ HAMMING_CODEWORDS[nibble]);
            if (distance === 0) { HAMMING_VALUE[byte] = nibble; HAMMING_CLEAN[byte] = 1; }
            else if (distance === 1) HAMMING_VALUE[byte] = nibble;
        }
        ODD_PARITY[byte] = countSetBits(byte) & 1;
    }

    const PACKET_SIZE = 33, PREFIX_SIZE = 5, MAX_BLOCK = 28;
    const DISPLAY_HEIGHT = 0.78125;   // X3.110 Table D1: the visible screen is the lower 0.78125 of the unit square

    // * * * Packets (CEA-516 §3) * * *
    /**
     * Whether a longitudinal check failed only where a recording that loses the end of each line fails it (decode-orc,
     * fails_at_burst_end): in the last three bits of a one-byte suffix, the last bits the line carries, the suffix
     * reading zeros from the first wrong one on, with every data byte passing its parity.
     */
    const BURST_END_BITS = 0xE0;
    const failsAtBurstEnd = (block, dataLength, syndrome) => {
        if (syndrome === 0 || dataLength + 1 !== block.length || (syndrome & ~BURST_END_BITS & 0xFF) !== 0) return false;
        const firstWrong = syndrome & -syndrome, fromFirst = ~(firstWrong - 1) & 0xFF;
        if ((block[block.length - 1] & fromFirst) !== 0) return false;
        for (let i = 0; i < dataLength; i++) if (!ODD_PARITY[block[i]]) return false;
        return true;
    };
    // A block that failed so is vouched for only on a recording that keeps losing line ends: on any other, two bits of a
    // data byte read the wrong way round look the same. At least a fifth of the checked blocks, weighed over about the
    // last 2,048, must bear the mark (KOIN 1990-03-30: 38 in 100 do, and only 35 in 100 pass outright)
    const BURST_END_SHARE = 0.2, BURST_END_WINDOW = 2048;

    const decodePacket = (packetBytes) => {
        const packet = { valid: false };
        const prefixNibbles = [];
        let correctedBytes = 0;
        for (let i = 0; i < PREFIX_SIZE; i++) {
            prefixNibbles.push(HAMMING_VALUE[packetBytes[i]]);
            if (prefixNibbles[i] < 0) return packet;
            if (!HAMMING_CLEAN[packetBytes[i]]) correctedBytes++;
        }
        // decode-orc PR #328 refuses a video line whose five prefix bytes all needed correction (a test signal read
        // as data) before it becomes a packet; a .t33 holds packets already, and decode-orc's own replay of one keeps
        // them, so they are only counted here
        packet.all_corrected = correctedBytes === PREFIX_SIZE;
        packet.whole = correctedBytes === 0;
        packet.valid = true;
        packet.channel = (prefixNibbles[0] << 8) | (prefixNibbles[1] << 4) | prefixNibbles[2];
        packet.attested = !!(HAMMING_CLEAN[packetBytes[0]] && HAMMING_CLEAN[packetBytes[1]] && HAMMING_CLEAN[packetBytes[2]]);
        packet.prefix = packetBytes.subarray(0, PREFIX_SIZE);
        packet.ci = prefixNibbles[3];                    // continuity index
        packet.ci_byte = packetBytes[3];
        const structure = prefixNibbles[4];
        packet.sync = !!(structure & 1);
        packet.not_full = !!(structure & 2);
        packet.suffix = (((structure >> 3) & 1) << 1) | ((structure >> 2) & 1);   // 0 none, 1 LRC, 2 LRC+spare, 3 burst
        const dataLength = MAX_BLOCK - [0, 1, 2, MAX_BLOCK][packet.suffix];
        // A synchronizing packet with no data block (PS says a 28-byte suffix) carries no group header; it is kept,
        // as decode-orc keeps it, so its continuity index still counts (a group open on its channel takes it as an
        // empty block)
        const data = packetBytes.slice(PREFIX_SIZE, PREFIX_SIZE + dataLength);
        packet.integrity = 'unchecked';
        packet.burst_end_lost = false;
        if (packet.suffix === 1 || packet.suffix === 2) {
            const block = packetBytes.subarray(PREFIX_SIZE, PREFIX_SIZE + MAX_BLOCK);
            let checksum = 0;
            for (const byte of block) checksum ^= byte;
            const syndrome = checksum ^ 0xFF;
            if (syndrome === 0) packet.integrity = 'clean';
            else if ((syndrome & (syndrome - 1)) === 0) {      // a single bit is wrong …
                const badParity = [];
                for (let position = 0; position < block.length; position++) if (!ODD_PARITY[block[position]]) badParity.push(position);
                if (badParity.length === 1) {                    // … and parity says which byte
                    if (badParity[0] < dataLength) data[badParity[0]] ^= syndrome;
                    packet.integrity = 'corrected';
                } else packet.integrity = 'damaged';
            } else packet.integrity = 'damaged';
            packet.burst_end_lost = failsAtBurstEnd(block, dataLength, syndrome);
            if (packet.burst_end_lost && packet.integrity === 'damaged') packet.integrity = 'tail_lost';
        }
        packet.data = data;
        // The whole 28-byte block as received, so a group can re-read a block whose PS byte was misread
        packet.block = packetBytes.subarray(PREFIX_SIZE, PREFIX_SIZE + MAX_BLOCK);
        return packet;
    };

    // * * * Data groups (§4) * * *
    const GROUP_HEADER_SIZE = 8, MAX_FURTHER_PACKETS = 67, MAX_FURTHER_PACKETS_CLEAN = 127, MAX_OPEN_GROUPS = 32, LOOSE_RUN_MAX_GAP = 2, MAX_OPEN_LOOSE_RUNS = 8,
        EMPTY_MIN_PACKETS = 20, EMPTY_RARE_FACTOR = 20;

    /** The nibble whose Hamming 8/4 codeword is nearest a byte (the preferred one where it ties for nearest). */
    const nearestNibble = (byte, preferred = -1) => {
        let best = 0, bestDistance = 9;
        for (let nibble = 0; nibble < 16; nibble++) {
            const distance = countSetBits(byte ^ HAMMING_CODEWORDS[nibble]);
            if (distance < bestDistance || (distance === bestDistance && nibble === preferred)) { best = nibble; bestDistance = distance; }
        }
        return best;
    };

    const decodeGroupHeader = (bytes, lowNibbleFirst = false) => {
        if (bytes.length < GROUP_HEADER_SIZE) return null;
        const nibbles = [];
        let attested = true, finalKnown = true;
        let guessed = 0;
        for (let i = 0; i < GROUP_HEADER_SIZE; i++) {
            nibbles.push(HAMMING_VALUE[bytes[i]]);
            if (!HAMMING_CLEAN[bytes[i]]) attested = false;
            if (nibbles[i] < 0) {
                // JS-only: a byte with two bits wrong (WSBT 1984 reads the type byte 0x15 as 0x2A in half its group
                // headers) is read as the nearest codeword, type 0 where that is among them; with more than two
                // header bytes past correction the header is taken as lost
                if (++guessed > 2) return null;
                nibbles[i] = nearestNibble(bytes[i], i === 0 ? 0 : -1);
                if (i === 5 || i === 6) finalKnown = false;
            }
        }
        const byteFrom = (first, second) => (lowNibbleFirst ? (second << 4) | first : (first << 4) | second);
        if (guessed) {
            const further = byteFrom(nibbles[3], nibbles[4]), finalBytes = byteFrom(nibbles[5], nibbles[6]);
            if (further > MAX_FURTHER_PACKETS || (finalKnown && finalBytes > MAX_BLOCK)) return null;
        }
        return {
            attested, type_attested: !!HAMMING_CLEAN[bytes[0]], guessed, final_known: finalKnown,
            type: nibbles[0], ci: nibbles[1], rep: nibbles[2], further: byteFrom(nibbles[3], nibbles[4]),
            final_bytes: byteFrom(nibbles[5], nibbles[6]), routing: nibbles[7]
        };
    };

    const detectHeaderNibbleOrder = (bytes, packetCount) => {
        let highFirst = 0, lowFirst = 0;
        for (let i = 0; i < packetCount; i++) {
            const packet = decodePacket(bytes.subarray(i * PACKET_SIZE, (i + 1) * PACKET_SIZE));
            if (!packet.valid || !packet.sync) continue;
            const asHigh = decodeGroupHeader(packet.data, false), asLow = decodeGroupHeader(packet.data, true);
            if (!asHigh || asHigh.guessed) continue;
            const plausible = (header) => !!header && header.further <= MAX_FURTHER_PACKETS && header.final_bytes <= MAX_BLOCK;
            if (plausible(asHigh) && !plausible(asLow)) highFirst++;
            else if (plausible(asLow) && !plausible(asHigh)) lowFirst++;
        }
        return lowFirst > highFirst;
    };

    class GroupAssembler {
        constructor(onGroup, lineCountKnown = false, lowNibbleFirst = false) {
            this.onGroup = onGroup;
            this.lowNibbleFirst = lowNibbleFirst;
            // A .t33 has no empty VBI lines, so the number of lines between a channel's packets is
            // unknown; a gap named by the continuity index is taken as it is.
            this.lineCountKnown = lineCountKnown;
            this.openGroups = new Map();
            this.looseRuns = new Map();                // channel → packets arriving with no group open (for salvage)
            this.onLoose = null;
            this.teletextChannels = new Set();         // channels seen carrying type-0 groups as transmitted
            this.idleFillChannels = new Set();
            this.burstEndShare = 0;                    // how much of late the recording has lost the ends of its lines
            this.channelPackets = new Map();           // channel → { total, empty } packets
            this.finalLengths = new Map();             // channel → Map(final block length → groups that gave it cleanly)
            this.clock = 0;
            this.stats = {
                packets: 0, prefix_bad: 0, prefix_test_signal: 0, prefix_whole: 0, header_bad: 0, orphans: 0,
                complete: 0, superseded: 0, unfinished: 0, foreign: 0,
                sync_misreads: 0, type_misreads: 0, width_misreads: 0, idle_fill: 0, loose_runs: 0, loose_packets: 0
            };
        }

        /** A block the suffix check vouches for: corrected, or clean with every byte passing parity (type 0). */
        _vouched(group, packet) {
            if (packet.integrity === 'corrected') return true;
            if (packet.integrity === 'tail_lost') return this.burstEndShare >= BURST_END_SHARE;    // (its parity all passed)
            if (packet.integrity !== 'clean') return false;
            if (group.header.type !== 0) return true;
            return packet.data.every((byte) => ODD_PARITY[byte]);
        }

        _tallyIntegrity(group, packet) {
            if (packet.integrity === 'damaged' || (packet.integrity === 'tail_lost' && !this._vouched(group, packet))) group.damaged += 1;
            else if (packet.integrity === 'unchecked' && packet.data.length > 0) group.unchecked += 1;
            // A clean longitudinal check with a byte failing parity: two wrong bits in one column
            else if (packet.integrity === 'clean' && !this._vouched(group, packet)) group.damaged += 1;
        }

        /** decode-orc PR #328: a block whose PS byte names another width than its group's is read at the group's width. */
        _atGroupWidth(group, packet) {
            if (!group.nominalLength || packet.data.length === group.nominalLength) return packet;
            // JS-only: a PS byte naming no data at all is a misread one too, on a channel that hardly ever sends such a
            // packet. Taken at its word, the block went missing with no hole left for it, and all after it moved up 27
            // bytes (KWTV 1983-10-28: one copy of page 030 in 150, listed as an edition of its own)
            if (!packet.data.length && (group.header.type !== 0 || !this._emptyIsRare(packet.channel))) return packet;
            this.stats.width_misreads += 1;
            return { ...packet, data: packet.block.slice(0, group.nominalLength), integrity: 'damaged' };
        }

        /** Whether next to none of a channel's packets name themselves empty (all suffix, as error-correction blocks are). */
        _emptyIsRare(channel) {
            const seen = this.channelPackets.get(channel);
            return !!seen && seen.total >= EMPTY_MIN_PACKETS && seen.empty * EMPTY_RARE_FACTOR < seen.total;
        }

        _appendPacket(group, packet) {
            if (!packet.data.length) return;
            group.lastOffset = group.stream.length;
            group.lastLength = packet.data.length;
            // 0 lost, 1 arrived, 2 vouched for by the block's suffix check
            const level = group.placeable ? (this._vouched(group, packet) ? 2 : 1) : 0;
            for (const byte of packet.data) {
                group.stream.push(byte);
                group.present.push(level);
            }
        }

        /** Norpak's byte-serial test pattern (idle fill): each byte is the one before shifted right by one. */
        static _isIdleFill(data, present) {
            let pairs = 0, steps = 0;
            for (let i = 0; i + 1 < data.length; i++) {
                if (!present[i] || !present[i + 1] || data[i] === data[i + 1]) continue;
                pairs++;
                if ((data[i + 1] & 0x3F) === ((data[i] >> 1) & 0x3F)) steps++;
            }
            return { pairs, pattern: pairs >= 64 && steps * 100 >= pairs * 50 };
        }

        _appendHole(group, missingPackets) {
            const length = missingPackets * group.nominalLength;
            for (let i = 0; i < length; i++) { group.stream.push(0); group.present.push(0); }
        }

        _emit(channel, group, outcome) {
            // decode-orc PR #328: a group that ended short keeps the length its header declared, the missing
            // blocks held open as a hole at its tail, so later links of a linked series keep their offsets
            if (outcome !== 'complete' && group.header.further > group.packetsSeen && group.nominalLength > 0) {
                this._appendHole(group, group.header.further - group.packetsSeen);
                group.lastOffset = group.stream.length - group.nominalLength;
                group.lastLength = group.nominalLength;
            }
            let end = group.lastOffset + group.lastLength;
            if (group.header.final_bytes === 0) end = group.lastOffset;
            else if (group.header.final_bytes < group.lastLength) end = group.lastOffset + group.header.final_bytes;
            end = Math.min(end, group.stream.length);
            const finished = {
                channel, channel_attested: group.attested, hdr: group.header, outcome,
                lost: group.lost, damaged: group.damaged, unchecked: group.unchecked,
                data: end > GROUP_HEADER_SIZE ? group.stream.slice(GROUP_HEADER_SIZE, end) : [],
                present: end > GROUP_HEADER_SIZE ? group.present.slice(GROUP_HEADER_SIZE, end) : [],
                clock: this.clock,
                // A header read from codewords guessed past correction can't vouch for a whole group (JS-only)
                intact: outcome === 'complete' && group.lost === 0 && group.damaged === 0 && group.unchecked === 0 && !group.header.guessed
            };
            this.stats[outcome] += 1;
            if (outcome === 'complete' && group.header.type !== 0) this.stats.foreign += 1;
            // An encoder's idle fill is not passed on as records
            const fill = GroupAssembler._isIdleFill(finished.data, finished.present);
            if (fill.pattern) this.idleFillChannels.add(channel);
            if (fill.pattern || (fill.pairs < 64 && this.idleFillChannels.has(channel))) { this.stats.idle_fill += 1; return; }
            if (group.header.type === 0 && group.header.type_attested && group.attested) this.teletextChannels.add(channel);
            this.onGroup(finished);
        }

        add(packet) {
            this.stats.packets += 1;
            this.clock += 1;
            if (!packet.valid) { this.stats.prefix_bad += 1; return; }
            // A line whose five prefix bytes all needed correction is a test signal or another service read as data
            // (decode-orc PR #328 refuses it before it becomes a packet). Kept, it took the place of a lost packet: on
            // WCCO 1989-05-06 4,586 such lines (55 55 ED .., read as channel 000, continuity 14) stood in for the
            // lost packet 14 of a group, and its copies, one packet short with no hole, became a second edition of the
            // page that drew the next page's opening over its text. Passed over, the gap is a hole the vote fills.
            if (packet.all_corrected) { this.stats.prefix_test_signal += 1; return; }
            if (packet.whole) this.stats.prefix_whole += 1;
            if (packet.integrity !== 'unchecked') this.burstEndShare += ((packet.burst_end_lost ? 1 : 0) - this.burstEndShare) / BURST_END_WINDOW;
            let seen = this.channelPackets.get(packet.channel);
            if (!seen) this.channelPackets.set(packet.channel, seen = { total: 0, empty: 0 });
            seen.total += 1;
            if (!packet.data.length) seen.empty += 1;
            if (packet.sync) this._begin(packet); else this._extend(packet);
        }

        _begin(packet) {
            const header = decodeGroupHeader(packet.data, this.lowNibbleFirst);
            if (!header) {
                // A data packet whose PS byte was misread as synchronizing: if the open group expects exactly
                // this continuity index next, the packet is that group's next block (decode-orc PR #328)
                const open = this.openGroups.get(packet.channel);
                if (open && packet.ci === (open.lastIndex + 1) % 16) {
                    this.stats.sync_misreads += 1;
                    this._extend({ ...packet, sync: false });
                    return;
                }
                this.stats.header_bad += 1;
                // With no group open, the packet is a group's start with its header damaged, or a data packet of a
                // group whose start was lost: either way the head of whatever follows it on the channel
                if (!open) { this._endLoose(packet.channel); this._extendLoose(packet, true); }
                return;
            }
            // A teletext channel carries nothing but type 0: a type corrected into another value there is a misread
            if (header.type !== 0 && !header.type_attested && this.teletextChannels.has(packet.channel)) {
                header.type = 0;
                this.stats.type_misreads += 1;
            }
            // The final block's length only trims the last block (§4.2.6): one that did not decode is read as the length the
            // channel's clean headers usually give, or as a full block before any has come (decode-orc)
            if (header.attested) {
                if (!this.finalLengths.has(packet.channel)) this.finalLengths.set(packet.channel, new Map());
                const lengths = this.finalLengths.get(packet.channel);
                lengths.set(header.final_bytes, (lengths.get(header.final_bytes) || 0) + 1);
            } else if (!header.final_known) {
                let most = 0;
                header.final_bytes = MAX_BLOCK;
                for (const [length, count] of this.finalLengths.get(packet.channel) || []) if (count > most) { most = count; header.final_bytes = length; }
                this.stats.final_lengths_assumed = (this.stats.final_lengths_assumed || 0) + 1;
            }
            this._endLoose(packet.channel);              // whatever ran loose on the channel ended before this group
            // CEA-516 caps a group at 67 further blocks, but some services sent longer ones (WBBM 1983-10-31: its
            // largest pages in groups of 69 to 75 packets, every copy dropped, so ten pages were missing). A header
            // whose every byte arrived clean may run longer; a damaged one keeps the standard's limit
            if (header.further > (header.attested && !header.guessed ? MAX_FURTHER_PACKETS_CLEAN : MAX_FURTHER_PACKETS)) return;
            if (this.openGroups.has(packet.channel)) {
                const previous = this.openGroups.get(packet.channel);
                this.openGroups.delete(packet.channel);
                this._emit(packet.channel, previous, 'superseded');
            } else if (this.openGroups.size >= MAX_OPEN_GROUPS) {
                // JS-only: decode-orc refuses a new group while 32 are open, but channels misread from damaged
                // prefixes open groups that never hear another packet, and once they fill the table every later
                // group on the service's own channel is refused (CBS 1985-04-14: two of the three copies of the Broad
                // Street ad, and most of the pages after the first few minutes). The group that has waited longest for
                // a packet is closed as unfinished to make room.
                let stalest = null, stalestLine = Infinity;
                for (const [channel, open] of this.openGroups) if (open.lastLine < stalestLine) { stalest = channel; stalestLine = open.lastLine; }
                const evicted = this.openGroups.get(stalest);
                this.openGroups.delete(stalest);
                this.stats.groups_evicted = (this.stats.groups_evicted || 0) + 1;
                this._emit(stalest, evicted, 'unfinished');
            }
            const group = {
                header, attested: packet.attested, lastIndex: packet.ci, lastLine: this.clock,
                stream: [], present: [], nominalLength: packet.data.length, placeable: true, packetsSeen: 0,
                lastOffset: 0, lastLength: 0, lost: 0, damaged: 0, unchecked: 0
            };
            this._tallyIntegrity(group, packet);
            this._appendPacket(group, packet);
            if (header.further === 0) { this._emit(packet.channel, group, 'complete'); return; }
            this.openGroups.set(packet.channel, group);
        }

        /** How many packets were lost before this one, judged from its continuity index. */
        _missingPackets(group, packet, linesBetween) {
            const expectedIndex = (group.lastIndex + 1) % 16;
            const indexGap = pythonMod(packet.ci - expectedIndex, 16);
            if (indexGap <= linesBetween) return indexGap;
            const room = group.header.further - group.packetsSeen;
            const limit = Math.min(linesBetween, room, 15);
            let bestGap = 0, bestDistance = 99;
            for (let gap = 0; gap <= limit; gap++) {
                const distance = countSetBits(packet.ci_byte ^ HAMMING_CODEWORDS[(expectedIndex + gap) % 16]);
                if (distance < bestDistance) { bestGap = gap; bestDistance = distance; }
            }
            return bestGap;
        }

        _extend(packet) {
            const group = this.openGroups.get(packet.channel);
            if (!group) { this.stats.orphans += 1; this._extendLoose(packet, false); return; }
            // JS-only: a packet whose continuity index jumped, followed by one whose index falls inside the jump, had
            // its own index misread (13 read as 15, 11 as 0: one bit of the Hamming byte). It was the packet just
            // before the one that follows it, and of the packets the jump took for lost only those before it were;
            // the rest of the hole held for them is taken out again. Left in, each misread moved the rest of the group
            // a block or more and used up its count of packets early (CBS 1985-04-14: the second copy of the Broad
            // Street ad came out with 30 packets "lost" and blocks out of place, and matched no other copy)
            const pending = group.jumped;
            group.jumped = null;
            const fromBefore = pending ? pythonMod(packet.ci - pending.before, 16) : 0;
            // (its index byte at most three bits from the one it stood for: two bits misread)
            if (pending && fromBefore >= 2 && fromBefore <= pending.missing + 1 &&
                countSetBits(pending.ciByte ^ HAMMING_CODEWORDS[pythonMod(packet.ci - 1, 16)]) <= 3) {
                const reallyMissing = fromBefore - 2, extra = pending.missing - reallyMissing;
                const bytes = extra * group.nominalLength;
                group.stream.splice(pending.holeAt + reallyMissing * group.nominalLength, bytes);
                group.present.splice(pending.holeAt + reallyMissing * group.nominalLength, bytes);
                group.lastOffset -= bytes;
                group.lost -= extra;
                group.packetsSeen -= extra;
                group.lastIndex = pythonMod(packet.ci - 1, 16);
                this.stats.index_misreads = (this.stats.index_misreads || 0) + 1;
            }
            const linesBetween = this.lineCountKnown ? this.clock - group.lastLine - 1 : 15;
            const missing = this._missingPackets(group, packet, linesBetween);
            if (missing) {
                group.lost += missing;
                const room = group.header.further - group.packetsSeen;
                group.packetsSeen = Math.min(group.packetsSeen + missing, group.header.further);
                if (missing > room) group.placeable = false;
                else {
                    group.jumped = { ciByte: packet.ci_byte, before: group.lastIndex, missing, holeAt: group.stream.length, holeBytes: missing * group.nominalLength };
                    this._appendHole(group, missing);
                }
            }
            group.lastIndex = (group.lastIndex + 1 + missing) % 16;
            group.lastLine = this.clock;
            const block = this._atGroupWidth(group, packet);
            this._tallyIntegrity(group, block);
            this._appendPacket(group, block);
            group.packetsSeen += 1;
            if (group.packetsSeen >= group.header.further) {
                this.openGroups.delete(packet.channel);
                this._emit(packet.channel, group, 'complete');
            }
        }

        flush() {
            for (const channel of [...this.openGroups.keys()]) {
                const group = this.openGroups.get(channel);
                this.openGroups.delete(channel);
                this._emit(channel, group, 'unfinished');
            }
            for (const channel of [...this.looseRuns.keys()]) this._endLoose(channel);
        }

        /**
         * decode-orc PR #328: packets of a teletext channel that arrive with no group open — the body of a group
         * whose synchronizing packet was lost — are collected as a loose run, with a hole wherever the continuity
         * index says up to two packets went missing, for salvage to find the record they belong to.
         */
        _extendLoose(packet, starts) {
            if (!this.onLoose || !packet.data.length || !this.teletextChannels.has(packet.channel)) return;
            const append = (open) => {
                const { run } = open, width = run.block_bytes, atWidth = packet.data.length === width;
                let vouched = atWidth && (packet.integrity === 'corrected' || packet.integrity === 'clean' ||
                    (packet.integrity === 'tail_lost' && this.burstEndShare >= BURST_END_SHARE));
                if (vouched && packet.integrity === 'clean') {
                    for (let i = 0; i < width; i++) if (!ODD_PARITY[packet.data[i]]) { vouched = false; break; }
                }
                const level = vouched ? 2 : 1;
                for (let i = 0; i < width; i++) {
                    run.data.push(i < packet.data.length ? packet.data[i] : packet.block[i]);
                    run.present.push(level);
                }
                run.packets += 1;
                open.lastIndex = packet.ci;
            };
            const open = this.looseRuns.get(packet.channel);
            if (open && !starts) {
                const gap = pythonMod(packet.ci - (open.lastIndex + 1), 16);
                const lines = this.lineCountKnown ? this.clock - open.lastLine - 1 : Infinity;
                const blocks = open.run.data.length / open.run.block_bytes;
                if (gap <= LOOSE_RUN_MAX_GAP && gap <= lines && blocks + gap + 1 <= MAX_FURTHER_PACKETS + 1) {
                    for (let i = 0; i < gap * open.run.block_bytes; i++) { open.run.data.push(0); open.run.present.push(0); }
                    append(open);
                    open.lastLine = this.clock;
                    return;
                }
            }
            if (open) this._endLoose(packet.channel);
            if (this.looseRuns.size >= MAX_OPEN_LOOSE_RUNS) return;
            const fresh = {
                run: { channel: packet.channel, data: [], present: [], packets: 0, starts_sync: starts, block_bytes: packet.data.length, clock: 0 },
                lastIndex: packet.ci, lastLine: this.clock
            };
            append(fresh);
            this.looseRuns.set(packet.channel, fresh);
        }

        _endLoose(channel) {
            const open = this.looseRuns.get(channel);
            if (!open) return;
            this.looseRuns.delete(channel);
            this.stats.loose_runs += 1;
            this.stats.loose_packets += open.run.packets;
            open.run.clock = this.clock;
            if (this.onLoose) this.onLoose(open.run);
        }
    }

    // * * * Records (§5) * * *
    /** Reads Hamming-coded nibbles one at a time; remembers whether any was bad or corrected. */
    class NibbleReader {
        constructor(bytes) { this.bytes = bytes; this.position = 0; this.failed = false; this.clean = true; }

        next() {
            if (this.failed || this.position >= this.bytes.length) { this.failed = true; return -1; }
            const value = HAMMING_VALUE[this.bytes[this.position]];
            if (value < 0) { this.failed = true; return -1; }
            if (!HAMMING_CLEAN[this.bytes[this.position]]) this.clean = false;
            this.position += 1;
            return value;
        }
    }

    const FLAG_NAMES = ['caption', 'delay', 'index', 'more', 'cyclic', 'auto_acquire', 'support_needed',
        'priority', 'alarm', 'update', 'support_record'];

    const decodeRecordHeader = (bytes) => {
        if (bytes.length < 5) return null;
        const reader = new NibbleReader(bytes);
        const recordType = reader.next(), descriptor = reader.next();
        if (reader.failed) return null;
        const header = { type: recordType };
        const longAddress = descriptor & 1, isLinked = descriptor & 2, hasFlags = descriptor & 4, hasExtensions = descriptor & 8;
        const digitCount = longAddress ? 9 : 3;
        let digits = [];
        for (let i = 0; i < digitCount; i++) digits.push(reader.next());
        if (reader.failed) return null;
        if (!longAddress) digits = [0, 0, 0, 0, ...digits, 0, 0];
        header.address = digits.reduce((address, digit) => address * 16 + digit, 0);
        header.long_form = !!longAddress;
        header.linked = false; header.more_links = false; header.order = 0;
        if (isLinked) {
            const linkHigh = reader.next(), linkLow = reader.next();
            if (reader.failed) return null;
            header.linked = true;
            header.more_links = !!(linkHigh & 8);
            header.order = ((linkHigh & 7) << 4) | linkLow;
        }
        header.flags = Object.fromEntries(FLAG_NAMES.map((name) => [name, false]));
        header.version = 0;
        if (hasFlags) {
            let flagGroup = 1;
            for (; ;) {
                const presence = reader.next();
                if (reader.failed) return null;
                for (let pair = 0; pair < 3; pair++) {
                    if (!((presence >> pair) & 1)) continue;
                    for (let half = 0; half < 2; half++) {
                        const flags = reader.next();
                        if (reader.failed) return null;
                        const flagIndex = pair * 2 + half + 1;
                        if (flagGroup !== 1) continue;
                        if (flagIndex === 3) {
                            header.flags.caption = !!(flags & 8); header.flags.delay = !!(flags & 4); header.flags.index = !!(flags & 2);
                        } else if (flagIndex === 4) {
                            header.flags.more = !!(flags & 8); header.flags.cyclic = !!(flags & 4);
                            header.flags.auto_acquire = !!(flags & 2); header.flags.support_needed = !!(flags & 1);
                        } else if (flagIndex === 5) {
                            header.flags.priority = !!(flags & 8); header.flags.alarm = !!(flags & 4);
                            header.flags.update = !!(flags & 2); header.flags.support_record = !!(flags & 1);
                        } else if (flagIndex === 6) header.version = flags;
                    }
                }
                if (!(presence & 8)) break;
                flagGroup += 1;
            }
        }
        header.attested = reader.clean;
        header.extensions = [];
        if (hasExtensions) {
            for (; ;) {
                const intro = reader.next(), size = reader.next();
                if (reader.failed) return null;
                const extensionData = [];
                for (let i = 0; i < size; i++) extensionData.push(reader.next());
                if (reader.failed) return null;
                header.extensions.push([intro & 7, size, extensionData]);
                if (!(intro & 8)) break;
            }
        }
        header.header_bytes = reader.position;
        return header;
    };

    const isShortAddress = (address) => (shiftRight(address, 20) & 0xFFFF) === 0 && (address % 256) === 0;
    const addressText = (address) => (isShortAddress(address) ? toHex(shiftRight(address, 8) & 0xFFF, 3) : toHex(address, 9));

    const reservedPurpose = (channel, address) => {
        const shortAddress = isShortAddress(address) ? (shiftRight(address, 8) & 0xFFF) : 0x1000;
        if (shortAddress === 0xFFF) return 'Support Record';
        if (channel === 0 && shortAddress === 0) return 'Master Index / power-up';
        if (channel === 0 && shortAddress === 0xFFE) return 'Service Application Record';
        if (channel === 0xA00 && shortAddress === 0) return 'Start of captioning';
        if (channel === 0xB00 && shortAddress === 0) return 'Start of Flash';
        return '';
    };

    /** Groups → messages (a single record, or an assembled linked series, §5.2.6). */
    class RecordAssembler {
        constructor(onMessage) {
            this.onMessage = onMessage;
            this.openSeries = new Map();
            this.reservedSeries = new Set();
            this.sequence = 0;
            this.stats = { groups: 0, foreign: 0, header_bad: 0, records: 0 };
            this.foreign = new Map();
            this.foreignGroups = [];                  // other services' groups, for the messages they carry
            this.foreignBytes = 0;
        }

        /** A group of a reserved type that plainly carries a page: clean identity, presentation type, opens with SO. */
        static _carriesPage(group) {
            if (!group.channel_attested || !group.hdr.attested) return null;
            const header = decodeRecordHeader(group.data);
            if (!header || !header.attested || !isPresentation(header.type)) return null;
            if (header.header_bytes >= group.data.length || group.data[header.header_bytes] !== 0x0E ||
                !group.present[header.header_bytes]) return null;
            return header;
        }

        add(group) {
            this.stats.groups += 1;
            if (group.hdr.type !== 0) {
                // decode-orc PR #328: a page a service sent in a group of a reserved type, and the later records of its series
                const seriesKey = (header) => `${group.channel},${group.hdr.type},${header.address}`;
                const page = RecordAssembler._carriesPage(group);
                if (page) this.reservedSeries.add(seriesKey(page));
                let isPage = !!page;
                if (!isPage && group.channel_attested && group.hdr.attested) {
                    const header = decodeRecordHeader(group.data);
                    isPage = !!(header && header.attested && header.linked && header.order > 0 &&
                        this.reservedSeries.has(seriesKey(header)));
                }
                if (isPage) return this._addRecord(group);
            }
            if (group.hdr.type !== 0) {                          // not teletext (another data service)
                this.stats.foreign += 1;
                if (group.channel_attested && group.hdr.attested) {
                    const key = `${group.channel},${group.hdr.type}`;
                    this.foreign.set(key, (this.foreign.get(key) || 0) + 1);
                    if (group.data.length && this.foreignBytes + group.data.length <= FOREIGN_MAX_BYTES) {
                        this.foreignGroups.push({ channel: group.channel, type: group.hdr.type, clock: group.clock, data: group.data, present: group.present });
                        this.foreignBytes += group.data.length;
                    }
                }
                return;
            }
            this._addRecord(group);
        }

        _addRecord(group) {
            const header = decodeRecordHeader(group.data);
            if (!header) { this.stats.header_bad += 1; return; }
            this.stats.records += 1;
            const data = group.data.slice(header.header_bytes), present = group.present.slice(header.header_bytes);
            const attested = header.attested && group.channel_attested;
            if (!header.linked) {
                this.onMessage({
                    channel: group.channel, address: header.address, long_form: header.long_form, type: header.type,
                    flags: { ...header.flags }, version: header.version, extensions: header.extensions,
                    data, present, complete: true, intact: group.intact, attested, header_attested: header.attested,
                    aligned: true, records: 1, clock: group.clock
                });
                return;
            }
            // A linked record that is both first and last is a later record whose link order was misread as 0
            if (header.order === 0 && !header.more_links) { this.stats.misread_first = (this.stats.misread_first || 0) + 1; return; }
            const key = `${group.channel},${header.address},${header.version}`;
            let series = this.openSeries.get(key);
            if (!series) {
                if (this.openSeries.size >= 64) {                 // too many open: give up on the oldest
                    let oldestKey = null, oldestSequence = Infinity;
                    for (const [openKey, open] of this.openSeries) {
                        if (open.sequence < oldestSequence) { oldestSequence = open.sequence; oldestKey = openKey; }
                    }
                    const oldest = this.openSeries.get(oldestKey);
                    this.openSeries.delete(oldestKey);
                    this._emit(oldest, false);
                }
                series = {
                    channel: group.channel, address: header.address, long_form: header.long_form, type: header.type,
                    flags: { ...header.flags }, version: header.version, extensions: header.extensions, parts: new Map(),
                    final: 999, intact: true, attested: false, header_attested: false, sequence: this.sequence++
                };
                this.openSeries.set(key, series);
            }
            if (header.order === 0) {
                series.flags = { ...header.flags }; series.extensions = header.extensions; series.type = header.type;
            }
            if (!group.intact) series.intact = false;
            if (attested) series.attested = true;
            if (header.attested) series.header_attested = true;
            if (!header.more_links) series.final = header.order;
            series.parts.set(header.order, [data, present]);
            series.clock = group.clock;
            // No record comes after the last one: a part held under a higher order had its order misread
            if (series.final <= 127) for (const order of [...series.parts.keys()]) if (order > series.final) series.parts.delete(order);
            if (series.final <= 127 && series.parts.size === series.final + 1) {
                this.openSeries.delete(key);
                this._emit(series, true);
            }
        }

        _emit(series, complete) {
            // A series that never received its first record is no message anyone was shown (decode-orc PR #328)
            if (!series.parts.has(0)) { this.stats.without_first = (this.stats.without_first || 0) + 1; return; }
            series.complete = complete;
            series.aligned = complete;
            series.records = series.parts.size;
            const orders = [...series.parts.keys()].sort((a, b) => a - b);
            series.data = [];
            series.present = [];
            for (const order of orders) {
                const [partData, partPresent] = series.parts.get(order);
                series.data = series.data.concat(partData);
                series.present = series.present.concat(partPresent);
            }
            this.onMessage(series);
        }

        flush() {
            for (const key of [...this.openSeries.keys()]) {
                const series = this.openSeries.get(key);
                this.openSeries.delete(key);
                this._emit(series, false);
            }
        }
    }

    // * * * Records (§5) * * *

    // ---------------------------------------------------------------------------
    // Record catalog and voting of damaged copies
    // A copy is [dataBytes, presentFlags]; presentFlags[i] is 0 where byte i was lost.
    // ---------------------------------------------------------------------------
    const MAX_COPIES = 64;                            // decode-orc PR #328 keeps 64 copies per record

    /** The length most copies agree on (ties go to the longer one). */
    const votedLength = (copies, included) => {
        let bestLength = 0, bestSupport = 0;
        copies.forEach(([data], i) => {
            if (included && !included[i]) return;
            let support = 0;
            copies.forEach(([otherData], j) => {
                if ((!included || included[j]) && otherData.length === data.length) support++;
            });
            if (support > bestSupport || (support === bestSupport && data.length > bestLength)) {
                bestLength = data.length;
                bestSupport = support;
            }
        });
        return bestLength;
    };

    /**
     * Byte-by-byte vote in three tiers (decode-orc PR #328): a byte whose block the suffix check vouched for
     * beats a parity-clean one, which beats a corrupt one; within a tier the most copies win, then the newest.
     * `vouching` (one flag per copy) says whose vouched bytes count as vouched; null = none.
     */
    // Columns 2 and 3 hold the PDI commands (and in text, the space, digits and punctuation): a reading there is
    // left to the grammar, which can tell a command from an operand
    const isCommandColumn = (byte) => (byte & 0x7F) >= 0x20 && (byte & 0x7F) <= 0x3F;
    const voteOverCopies = (copies, included, vouching = null) => {
        const length = votedLength(copies, included);
        const data = new Array(length).fill(0), present = new Array(length).fill(0), ties = [], contested = [], alternatives = [];
        for (let position = 0; position < length; position++) {
            const weight = new Map(), newestCopy = new Map(), vouchedWeight = new Map(), vouchedNewest = new Map();
            copies.forEach(([copyData, copyPresent], copyIndex) => {
                if (included && !included[copyIndex]) return;
                if (position >= copyData.length || (position < copyPresent.length && !copyPresent[position])) return;
                const value = copyData[position];
                weight.set(value, (weight.get(value) || 0) + 255);
                newestCopy.set(value, copyIndex);
                if (vouching && vouching[copyIndex] && copyPresent[position] === 2) {
                    vouchedWeight.set(value, (vouchedWeight.get(value) || 0) + 255);
                    vouchedNewest.set(value, copyIndex);
                }
            });
            if (!weight.size) continue;
            // (with the vouched copies' readings, where any: settleByTemplate tells a byte they agree on from one in doubt)
            if (weight.size > 1) alternatives.push([position, [...weight.entries()], vouchedWeight.size ? [...vouchedWeight.entries()] : null]);
            const tierOf = (value) => (vouchedWeight.has(value) ? 2 : ODD_PARITY[value]);
            const weightOf = (value) => (tierOf(value) === 2 ? vouchedWeight.get(value) : weight.get(value));
            const newestOf = (value) => (tierOf(value) === 2 ? vouchedNewest.get(value) : newestCopy.get(value));
            let winner = null;
            for (const value of weight.keys()) {
                if (winner === null) { winner = value; continue; }
                const tier = tierOf(value), winnerTier = tierOf(winner);
                if (tier < winnerTier) continue;
                // JS-only: between readings level in their tier, the one more copies received in all wins before the
                // newer (KDFW 1989-02-18's "M" of Alpha-bytes: one copy whose checks passed read twelve bytes
                // otherwise, against two that agreed; the newer won every tie, and a white disc covered the page)
                if (tier === winnerTier && !(weightOf(value) > weightOf(winner) ||
                    (weightOf(value) === weightOf(winner) && (weight.get(value) > weight.get(winner) ||
                        (weight.get(value) === weight.get(winner) && newestOf(value) > newestOf(winner)))))) continue;
                winner = value;
            }
            // JS-only: a vouched reading beats the rest of its column only while the vouched copies agree on it (CBS
            // 1990-03-23, where the suffix check passed packets with the same misreads in them again and again):
            //  - where another reading is vouched for too and the vouched copies split less than three to one, the
            //    reading most copies hold in all wins ("LITHUANIA" came out "LI$HUANIA", 7 vouched copies against 3
            //    vouched and 38 more reading "T"; "Stoc+ Index", 13 vouched for "+" against 7 vouched and 28 more
            //    reading "k"), when it is held by eight copies at least and twice as many (CBS 1984-10-02: the rule
            //    under News Update, 0x52 held by 19, all vouched, against 0x4A held by 30, 10 vouched, stays red, and
            //    "with" stays "with"; KLFY 1992-05-01's S&P list: "LNC" held by 28, all vouched, stays "LNC");
            //  - a reading vouched for by no copy (or few) wins when it is held by sixteen copies at least and eight
            //    times as many as the vouched one in all (the index: a line feed held by 36 copies lost to 0x94 held by
            //    2 vouched ones, and the "Stock Index" row was drawn over the "Finance" row; 02002: 0x4C held by 40
            //    copies lost to 0x8C, a clear screen, held by 5 vouched ones and the Industrials chart lost its frame);
            //  - where the vouched reading has bits 7 and 6 as 10, the reading with them 01 wins when held by eight
            //    copies at least and more in all: the misread 1985-06-29 makes too (02002: "O" held by 35 lost to SI
            //    held by 10 vouched ones, and the text "For the 5 business days" was never drawn; 02001: "]" held by 19
            //    lost to 0x9D held by 17, 16 vouched, and the NYSE Volumes title was drawn twice, the second askew)
            if (tierOf(winner) === 2) {
                let vouchedSecond = 0;
                for (const [value, vouched] of vouchedWeight) if (value !== winner) vouchedSecond = Math.max(vouchedSecond, vouched);
                if (vouchedSecond && vouchedWeight.get(winner) < 3 * vouchedSecond) {
                    // (a reading with bits 7 and 6 as 01 is backed by the copies that hold it as 10, below)
                    const backed = (value) => weight.get(value) +
                        ((value & 0xC0) === 0x40 ? weight.get(value ^ 0xC0) || 0 : 0);
                    for (const [value, held] of weight) {
                        if (ODD_PARITY[value] && held >= 8 * 255 && backed(value) >= 2 * backed(winner)) winner = value;
                    }
                } else {
                    const swapped = (winner & 0xC0) === 0x80 ? winner ^ 0xC0 : null;
                    for (const [value, held] of weight) {
                        if (value === winner || !ODD_PARITY[value]) continue;
                        if ((held >= 16 * 255 && held >= 8 * weight.get(winner)) ||
                            (value === swapped && held >= 8 * 255 && held > weight.get(winner))) { winner = value; break; }
                    }
                }
            }
            // JS-only: a reading that fails parity is one bit from what was sent, so it backs a passing reading one
            // bit away from it. Between two passing readings of one tier, the one such failed reads back (and the
            // other doesn't) wins when they outnumber the margin it lost by, outside columns 2 and 3 (CBS 1984-02-27 page 047: a line feed
            // held by 14 copies and backed by 25 reading 0x4A lost to "D" held by 11)
            if (tierOf(winner) >= 1 && !isCommandColumn(winner)) {
                const flipBacking = (value) => {
                    let backing = 0;
                    for (const [failed, failedWeight] of weight) {
                        if (ODD_PARITY[failed] || countSetBits((failed ^ value) & 0xFF) !== 1) continue;
                        // ... not 0xFF, which is what a copy holds where its packets lost the signal (a run of them),
                        // and backs DEL only by chance (CBS 1992-04-06 page 003: 30 copies holding 0xFF there outweighed
                        // 26 that read the SO switching to the drawing set, and the drawing came out as text)
                        if (failed === 0xFF) continue;
                        backing += failedWeight;
                    }
                    return backing;
                };
                const winnerBacking = flipBacking(winner);
                let challenger = null, challengerScore = 0;
                for (const value of weight.keys()) {
                    if (value === winner || tierOf(value) !== tierOf(winner) || isCommandColumn(value)) continue;
                    // ... only where one of the two is a control code: a line feed read as a letter breaks a page's layout
                    if ((value & 0x7F) >= 0x20 && (winner & 0x7F) >= 0x20) continue;
                    const backing = flipBacking(value) - winnerBacking;
                    if (backing <= 0) continue;
                    const score = weightOf(value) + backing - weightOf(winner);
                    if (weightOf(value) < 2 * 255 || backing < weightOf(winner)) continue;
                    if (score > 0 && score > challengerScore) { challenger = value; challengerScore = score; }
                }
                if (challenger !== null) winner = challenger;
            }
            data[position] = winner;
            present[position] = tierOf(winner) === 2 ? 2 : 1;
            const tied = [...weight.keys()].filter((value) => value !== winner &&
                tierOf(value) === tierOf(winner) && weightOf(value) === weightOf(winner) && weight.get(value) === weight.get(winner));
            if (tied.length) ties.push([position, [winner, ...tied]]);
            // JS-only: a reading outvoted but held by two or more copies and at least a sixth of the winner's weight,
            // passing parity as well, is kept as a contender the grammar may prefer (see settleContestedByGrammar)
            else {
                let runnerUp = null;
                for (const value of weight.keys()) {
                    if (value === winner || tierOf(value) !== tierOf(winner)) continue;
                    if (runnerUp === null || weightOf(value) > weightOf(runnerUp)) runnerUp = value;
                }
                if (runnerUp !== null && weightOf(runnerUp) >= 2 * 255 && weightOf(runnerUp) * 6 >= weightOf(winner)) contested.push([position, [winner, runnerUp]]);
            }
        }
        return [data, present, ties, contested, alternatives];
    };

    /** [bytes compared, bytes equal] between a copy (shifted by `slip`) and the vote. */
    const agreementWithVote = ([copyData, copyPresent], [voteData, votePresent], slip) => {
        let compared = 0, agreed = 0;
        for (let position = 0; position < voteData.length; position++) {
            const source = position + slip;
            if (!votePresent[position] || source < 0 || source >= copyData.length ||
                (source < copyPresent.length && !copyPresent[source])) continue;
            compared++;
            if (copyData[source] === voteData[position]) agreed++;
        }
        return [compared, agreed];
    };
    const isOutlier = ([compared, agreed]) => compared >= 16 && agreed * 100 < compared * 50;
    // A copy's vouched bytes outrank the rest only if it agrees with nearly all of the provisional vote
    const vouches = ([compared, agreed]) => compared > 0 && agreed * 100 >= compared * 90;
    const agreesBetter = ([comparedA, agreedA], [comparedB, agreedB]) =>
        agreedA * Math.max(1, comparedB) > agreedB * Math.max(1, comparedA);
    const shiftCopy = ([copyData, copyPresent], slip) => {
        const length = Math.max(0, copyData.length - slip);
        const data = new Array(length).fill(0), present = new Array(length).fill(0);
        for (let position = 0; position < length; position++) {
            const source = position + slip;
            if (source < 0 || source >= copyData.length || (source < copyPresent.length && !copyPresent[source])) continue;
            data[position] = copyData[source];
            present[position] = source < copyPresent.length ? copyPresent[source] : 1;
        }
        return [data, present];
    };

    /**
     * decode-orc PR #328: a copy whose group closed up over a block it lost without a hole agrees as far as that
     * block and holds the next block after it. Where fewer than half the copies reaching a position hold a byte, a
     * copy that (at the nearest 8 settled positions on one side) disagrees with the vote as it stands but agrees with
     * it one to three blocks further on abstains there. Returns, per copy, the positions to leave out (or null).
     */
    const CLOSED_UP_SHIFTS = [26, 27, 28, 52, 54, 56, 78, 81, 84], ALIGNMENT_WITNESSES = 8;
    const closedUpBytes = (copies, [voteData, votePresent], included) => {
        const length = voteData.length, holding = new Uint32Array(length), reaching = new Uint32Array(length);
        const has = ([data, present], position) => position < data.length && (position >= present.length || present[position] !== 0);
        copies.forEach((copy, c) => {
            if (included && !included[c]) return;
            const reach = Math.min(length, copy[0].length);
            for (let position = 0; position < reach; position++) {
                reaching[position]++;
                if (has(copy, position)) holding[position]++;
            }
        });
        const settled = (position) => votePresent[position] !== 0 && holding[position] >= 2 && holding[position] * 2 >= reaching[position];
        let any = false;
        for (let position = 0; position < length && !any; position++) any = holding[position] > 0 && !settled(position);
        if (!any) return null;
        const lanes = CLOSED_UP_SHIFTS.length + 1;
        let out = null;
        copies.forEach((copy, c) => {
            if (included && !included[c]) return;
            const [data] = copy, reach = Math.min(length, data.length), witnesses = [];
            const agreed = Array.from({ length: lanes }, () => [0]), judged = Array.from({ length: lanes }, () => [0]);
            for (let position = 0; position < reach; position++) {
                if (!has(copy, position) || !settled(position)) continue;
                witnesses.push(position);
                for (let lane = 0; lane < lanes; lane++) {
                    const at = position + (lane === 0 ? 0 : CLOSED_UP_SHIFTS[lane - 1]);
                    const counts = at < length && settled(at);
                    judged[lane].push(judged[lane][judged[lane].length - 1] + (counts ? 1 : 0));
                    agreed[lane].push(agreed[lane][agreed[lane].length - 1] + (counts && data[position] === voteData[at] ? 1 : 0));
                }
            }
            const majority = (lane, from, to) => {
                const count = judged[lane][to] - judged[lane][from];
                return count >= ALIGNMENT_WITNESSES / 2 && (agreed[lane][to] - agreed[lane][from]) * 2 >= count;
            };
            const moved = (from, to) => {
                const count = judged[0][to] - judged[0][from];
                if (count < ALIGNMENT_WITNESSES / 2 || majority(0, from, to)) return false;
                for (let lane = 1; lane < lanes; lane++) if (majority(lane, from, to)) return true;
                return false;
            };
            let next = 0;
            for (let position = 0; position < reach; position++) {
                while (next < witnesses.length && witnesses[next] < position) next++;
                if (!has(copy, position) || settled(position)) continue;
                const before = next > ALIGNMENT_WITNESSES ? next - ALIGNMENT_WITNESSES : 0;
                const after = Math.min(witnesses.length, next + ALIGNMENT_WITNESSES);
                if (!moved(before, next) && !moved(next, after)) continue;
                if (!out) out = copies.map(() => []);
                out[c].push(position);
            }
        });
        return out;
    };

    /** Vote a record from its damaged copies; copies that slipped by a few bytes are realigned. */
    const voteRecord = (copies) => {
        if (!copies.length) return [[], []];
        if (copies.length === 1) return copies[0];
        const provisional = voteOverCopies(copies), aligned = [...copies], included = copies.map(() => 1);
        const vouching = copies.map(() => 0);
        let dropped = 0;
        copies.forEach((copy, i) => {
            const unshifted = agreementWithVote(copy, provisional, 0);
            if (!isOutlier(unshifted)) { vouching[i] = vouches(unshifted) ? 1 : 0; return; }
            let best = unshifted, bestSlip = 0;
            for (let slip = -8; slip <= 8; slip++) {
                if (slip === 0) continue;
                const agreement = agreementWithVote(copy, provisional, slip);
                if (!isOutlier(agreement) && agreesBetter(agreement, best)) { best = agreement; bestSlip = slip; }
            }
            if (bestSlip) { aligned[i] = shiftCopy(copy, bestSlip); vouching[i] = vouches(best) ? 1 : 0; return; }
            included[i] = 0;
            dropped++;
        });
        const voters = dropped === 0 || dropped * 2 >= copies.length ? null : included;
        const closedUp = closedUpBytes(aligned, provisional, voters);
        if (closedUp) {
            closedUp.forEach((positions, c) => {
                if (!positions.length) return;
                const [data, present] = aligned[c], placed = Array.from({ length: data.length }, (_, i) => (i < present.length ? present[i] : 1));
                for (const position of positions) placed[position] = 0;
                aligned[c] = [data, placed];
            });
        }
        return voteOverCopies(aligned, voters, vouching);
    };

    /** The "More" successor by the +1 rule on the two low BCD digits (…09 → …10). */
    const nextPageAddress = (address) => {
        const tens = (address >> 4) & 0xF, units = address & 0xF;   // low byte only: safe in 32-bit
        if (tens > 9 || units > 9) return null;
        const next = tens * 10 + units + 1;
        if (next > 99) return null;
        return (address - (address % 256)) + ((Math.floor(next / 10) << 4) | (next % 10));
    };

    /**
     * The More record a header extension names (§5.2.8.4): an address on this channel, NO_MORE when it designates
     * something else (a macro or another channel), or null when no extension redefines the More record.
     */
    const NO_MORE = -1;
    const moreAddressFromExtensions = (extensions, channel = 0) => {
        const number = (digits) => digits.reduce((value, digit) => value * 16 + (digit & 0xF), 0);
        for (const [meaning, size, digits] of extensions) {
            if (meaning !== 1 || digits.length !== size) continue;
            if (size === 0) return 0;
            if (size === 3) return number(digits) * 256;
            if (size === 9) return number(digits);
            if (size === 2) {
                const column = digits[0] & 0xF;
                if (column >= 2 && column <= 7) return NO_MORE;          // a macro, not a record
                continue;
            }
            if (size === 6 || size === 12) {
                const named = number(digits.slice(0, 3));
                if (named !== channel) return NO_MORE;
                return size === 6 ? number(digits.slice(3)) * 256 : number(digits.slice(3));
            }
        }
        return null;
    };

    const FLAGS_VOTED = ['caption', 'cyclic', 'priority', 'alarm', 'update', 'support_record',
        'support_needed', 'index', 'more'];

    const MAX_GRAMMAR_TRIALS = 32;                   // per record: each trial interprets the whole record
    let grammarChecker = null, roleReader = null;
    const ROLE_UNREAD = 0, ROLE_CONTROL = 1, ROLE_TRANSPARENT = 2, ROLE_TEXT = 3, ROLE_PDI = 4, ROLE_DEFINITION = 5, ROLE_OTHER = 6;

    /** How a receiver freshly reset reads each byte of a record: text, PDI, control … (naplps_read_roles). */
    const readRoles = (bytes) => {
        if (!roleReader) {
            roleReader = new Interpreter([256, 200]);
            roleReader.checkingOnly = true;
            roleReader.traceRoles = true;
        }
        roleReader.resetDecoder();
        roleReader.run(bytes);
        return roleReader.roles;
    };

    const grammarProblems = (bytes) => {
        if (!grammarChecker) {
            grammarChecker = new Interpreter([256, 200]);
            grammarChecker.checkingOnly = true;
        }
        grammarChecker.resetDecoder();
        grammarChecker.run(bytes);
        let characters = 0;
        for (const prim of grammarChecker.prims) if (prim.kind === 'char') characters++;
        return [grammarChecker.lintSevere, grammarChecker.lint, grammarChecker.firstSevereAt, [...grammarChecker.problemsAt], characters];
    };

    const settleTiesByGrammar = (data, ties) => {
        let best = data, [bestSevere, bestProblems, firstSevereAt] = grammarProblems(data);
        const untried = new Map(ties);
        let trials = 0;
        while (bestSevere > 0 && trials < MAX_GRAMMAR_TRIALS) {
            // Only a byte read before the first problem can have caused it: try the nearest one first.
            let position = -1;
            for (const tied of untried.keys()) if (tied < firstSevereAt && tied > position) position = tied;
            if (position < 0) break;
            const candidates = untried.get(position);
            untried.delete(position);
            for (const candidate of candidates.slice(1)) {
                trials++;
                const trial = [...best];
                trial[position] = candidate;
                const [severe, problems, severeAt] = grammarProblems(trial);
                if (severe < bestSevere && (problems < bestProblems || severe === 0)) {
                    best = trial; bestSevere = severe; bestProblems = problems; firstSevereAt = severeAt;
                    break;
                }
            }
        }
        return bestSevere === 0 ? best : data;       // only a vote that reads cleanly is trusted
    };

    /**
     * JS-only: a byte most copies misread the same way, where a few copies hold another reading that passes parity
     * too, is settled by the grammar when the other reading takes away a problem and adds no severe one. A
     * damaged-alike majority is common where a byte's bits sit badly on a worn tape (WIVB's master index: ten copies
     * read the second stroke of its "W" logo's 0x58 as 0x28, LINE, which broke the stroke and drew a line off the
     * screen; two held 0x58, as the stroke repeated 32 bytes on has it).
     */
    const MAX_CONTESTED_TRIALS = 24, TIE_SETTLE_MIN_COPIES = 8;
    const settleContestedByGrammar = (data, contested) => {
        let best = data, [bestSevere, bestProblems, , problemsAt] = grammarProblems(data);
        if (!bestProblems) return data;
        const untried = new Map(contested);
        let trials = 0;
        // Each problem in turn: only a byte read shortly before it can have caused it, most likely the nearest
        for (let k = 0; k < problemsAt.length && trials < MAX_CONTESTED_TRIALS && bestProblems > 0; k++) {
            const problemAt = problemsAt[k];
            const near = [...untried.keys()].filter((at) => at <= problemAt && problemAt - at <= 64).sort((p, q) => q - p);
            for (const position of near.slice(0, 4)) {
                if (trials >= MAX_CONTESTED_TRIALS) break;
                const [, candidate] = untried.get(position);
                untried.delete(position);
                trials++;
                const trial = [...best];
                trial[position] = candidate;
                const [severe, problems] = grammarProblems(trial);
                if (severe <= bestSevere && problems < bestProblems) {
                    best = trial; bestSevere = severe; bestProblems = problems;
                    break;
                }
            }
        }
        return best;
    };

    /**
     * JS-only: pages draw the same figure more than once (a logo in two colors, a shadow under it), so a stretch of
     * bytes misread alike in every copy is often found intact elsewhere in the record. Where the grammar finds a
     * problem, the 22 bytes around it are looked for elsewhere in the record, matching but for one to four bytes
     * at it; those bytes are taken from the other copy of the stretch when that takes the problem away and
     * adds no severe one (CBS 1984-02-27 page 050: "GGB" read as "G'\"", POINT and TEXT, in the first of its two
     * ExtraVision logos, which an error burst that cancelled itself out in the packet's check let through).
     */
    const TEMPLATE_BEFORE = 12, TEMPLATE_AFTER = 10, TEMPLATE_SLACK = 3, TEMPLATE_MAX_DIFFERENCES = 4, MAX_TEMPLATE_TRIALS = 24;
    const repairBySelfTemplate = (data) => {
        let best = data, [bestSevere, bestProblems, , problemsAt] = grammarProblems(data);
        if (!bestProblems) return data;
        let trials = 0;
        const done = new Set();
        for (const problemAt of problemsAt) {
            if (trials >= MAX_TEMPLATE_TRIALS || bestProblems === 0) break;
            const from = problemAt - TEMPLATE_BEFORE, to = problemAt + TEMPLATE_AFTER;
            if (from < 0 || to > best.length) continue;
            const value = (k) => best[k] & 0x7F;
            let repaired = false;
            for (let q = 0; q + (to - from) <= best.length && trials < MAX_TEMPLATE_TRIALS && !repaired; q++) {
                if (Math.abs(q - from) < to - from) continue;
                // The stretch must match exactly but for a few bytes at the problem and just before it
                const differing = [];
                let fits = true;
                for (let k = 0; k < to - from && fits; k++) {
                    if (value(from + k) === value(q + k)) continue;
                    const at = from + k;
                    if (at < problemAt - TEMPLATE_SLACK || at > problemAt + 2 || differing.length >= TEMPLATE_MAX_DIFFERENCES) fits = false;
                    else differing.push(k);
                }
                if (!fits || !differing.length) continue;
                const key = differing.map((k) => `${from + k}:${value(q + k)}`).join(',');
                if (done.has(key)) continue;
                done.add(key);
                trials++;
                const trial = [...best];
                for (const k of differing) trial[from + k] = withOddParity(value(q + k));
                const [severe, problems] = grammarProblems(trial);
                if (severe <= bestSevere && problems < bestProblems) { best = trial; bestSevere = severe; bestProblems = problems; repaired = true; }
            }
        }
        return best;
    };

    /**
     * JS-only: CBS 1984-02-27 misreads bits 6 and 5 of a byte swapped (01 for 10: 0x5C as 0x3C, 0x47 as 0x27), which
     * passes parity and turns an operand into a command. Where the grammar finds a problem, a byte from 0x20 to 0x3F
     * just after a drawing command it left with no operands is tried as the operand from 0x40 to 0x5F it would be swapped back, and kept when the
     * problem goes, no severe one comes and another page of the recording holds the command so put right (its
     * opcode and three operand bytes), twice a record at most (pages 094 to 096: a background rectangle that lost its size, drawing them
     * black instead of gray).
     */
    const MAX_SWAP_TRIALS = 24, MAX_SWAPS = 2, SWAP_EVIDENCE = 4, SWAP_LOOKBACK = 4, SWAP_UNEVIDENCED_GAIN = 2;
    const repairBySwappedBits = (data, seenElsewhere, unevidenced = false) => {
        let best = data, [bestSevere, bestProblems, , problemsAt] = grammarProblems(data);
        if (!bestProblems) return data;
        const isCommand = (k) => (best[k] & 0x7F) >= 0x20 && (best[k] & 0x7F) <= 0x3F;
        // The bytes a problem may come from, each with the runs that must hold it elsewhere in the recording
        const candidatesFor = (problemAt) => {
            const candidates = [], command = best[problemAt] & 0x7F;
            // The byte just after a drawing command left with no operands
            if (command >= 0x28 && command <= 0x37 && problemAt + 1 < best.length && isCommand(problemAt + 1)) {
                candidates.push({ at: problemAt + 1, evidenceFrom: [problemAt], lookedBack: false });
            }
            const runsAround = (at) => [at - 3, at - 2, at - 1, at].filter((from) => from >= 0);
            // JS-only: the command byte at the problem itself, where it came straight after an operand: it may be the
            // operand that went on (CBS 1984-10-02's second copy of page 008: POINT SET 0x4B read as 0x2B, LINE, which
            // moved the REAGAN story and piled its first lines along the bottom)
            if (problemAt >= 1 && isCommand(problemAt) && (best[problemAt - 1] & 0x7F) >= 0x40) {
                candidates.push({ at: problemAt, evidenceFrom: runsAround(problemAt), lookedBack: false });
            }
            // JS-only: a few bytes before the problem, a command byte straight after another command, which may be
            // the first one's operand (Finance on CBS 1984-10-02: POINT SET 0x4A read as 0x2A, twice, drew the "N" of
            // its title askew and a stray line across the page)
            for (let k = problemAt - 1; k >= Math.max(1, problemAt - SWAP_LOOKBACK); k--) {
                if (isCommand(k) && isCommand(k - 1)) { candidates.push({ at: k, evidenceFrom: runsAround(k), lookedBack: true }); break; }
            }
            return candidates;
        };
        let trials = 0, swaps = 0;
        const tried = new Set();
        for (const problemAt of problemsAt) {
            if (trials >= MAX_SWAP_TRIALS || !bestProblems || swaps >= MAX_SWAPS) break;
            for (const { at, evidenceFrom, lookedBack } of candidatesFor(problemAt)) {
                if (tried.has(at) || trials >= MAX_SWAP_TRIALS) continue;
                tried.add(at);
                trials++;
                const trial = [...best];
                trial[at] = withOddParity((best[at] & 0x7F) ^ 0x60);
                // The command as put right must be one the recording sends elsewhere, byte for byte; a swap found by
                // looking back may do without in a record kept from an intact copy, where it takes two problems or more
                // away (a title drawn once); a voted record leaves such bytes to the recording's own confusions
                const evidenced = evidenceFrom.some((from) => seenElsewhere(trial, from));
                if (!evidenced && !(lookedBack && unevidenced)) continue;
                const [severe, problems] = grammarProblems(trial);
                const gain = bestProblems - problems;
                if (severe <= bestSevere && gain > 0 && (evidenced || gain >= SWAP_UNEVIDENCED_GAIN)) {
                    best = trial; bestSevere = severe; bestProblems = problems; swaps++;
                    break;
                }
            }
        }
        return best;
    };

    /**
     * JS-only: CBS 1985-06-29 also misreads a byte's parity bit and bit 6 swapped (0x68 received as 0xA8, which passes
     * parity and reads as 0x28, LINE), so a whole copy can pass every check with an operand turned into a command.
     * Where the grammar finds a problem, a command byte that arrived with its parity bit set and bit 6 clear, at the
     * problem or just before it, is tried as the operand the swap would have come from; it is kept when it takes away eight problems or more, leaves three or fewer (or a twentieth), and
     * at least a quarter of the record's problems (a misread command throws everything after it out of step: one such
     * byte on the "Lone Justice" ad made 340 problems, and the poster drew as abstract shapes) and adds no severe one.
     */
    const MAX_HIGH_SWAPS = 8, HIGH_SWAP_LOOKBACK = 3, HIGH_SWAP_TRIALS = 48, HIGH_SWAP_MIN_GAIN = 8, HIGH_SWAP_LEFT = 3;
    // JS-only: the swap the other way turns SI or SO (0x8F, 0x8E) into "O" or "N" (0x4F, 0x4E), and the text after it
    // runs as drawing commands, its spaces as RESETs, until the grammar breaks a phrase later (CBS 1984-10-02 page
    // 005: "News Update (cont.)" cleared the screen, leaving the page black)
    const SHIFT_SWAP_LOOKBACK = 24, SHIFT_SWAP_VETO_COPIES = 8;
    const highSwapped = (byte) => {
        if ((byte & 0xC0) === 0x80 && (byte & 0x7F) >= 0x20 && (byte & 0x7F) <= 0x3F) return (byte & 0x3F) | 0x40;
        if (byte === 0x4E || byte === 0x4F) return byte ^ 0xC0;
        return null;
    };
    // JS-only: where a good share of the copies received the swapped reading itself, a smaller gain is enough: any
    // byte read with bits 7 and 6 as 10, a C0 control among them, is tried as its 01 reading, and kept when it takes a
    // problem away and adds no severe one (KOIN 1990-03-30's UPI News Briefs: the rule under the story is a LINE
    // whose operand 0x5B, "[", 29 of 49 copies received as 0x9B, ESC, all passing their checks; the line broke off
    // and was drawn from the corner of the screen across the page)
    const HELD_SWAP_MIN_COPIES = 4, HELD_SWAP_MIN_SHARE = 0.25, HELD_SWAP_LOOKBACK = 3, HELD_SWAP_TRIALS = 24;
    const repairByHeldSwap = (data, heldBy) => {
        if (!heldBy) return data;
        let best = data, [bestSevere, bestProblems, , problemsAt] = grammarProblems(data);
        let trials = 0;
        const tried = new Set();
        for (let k = 0; k < problemsAt.length && k < 32 && bestProblems > 0 && trials < HELD_SWAP_TRIALS; k++) {
            const problemAt = problemsAt[k];
            for (let at = Math.max(0, problemAt - HELD_SWAP_LOOKBACK); at <= problemAt && at < best.length; at++) {
                const byte = best[at];
                if (tried.has(at) || (byte & 0xC0) !== 0x80) continue;
                tried.add(at);
                const swapped = byte ^ 0xC0;
                const [held, received] = heldBy(at, swapped);
                if (held < HELD_SWAP_MIN_COPIES || held < HELD_SWAP_MIN_SHARE * received) continue;
                if (++trials > HELD_SWAP_TRIALS) break;
                const trial = [...best];
                trial[at] = swapped;
                const [severe, problems, , at2] = grammarProblems(trial);
                if (severe <= bestSevere && problems < bestProblems) {
                    best = trial; bestSevere = severe; bestProblems = problems; problemsAt = at2; k = -1;
                    break;
                }
            }
        }
        return best;
    };

    const repairByHighBitSwap = (data, ruledOut = null) => {
        let best = data, [bestSevere, bestProblems, , problemsAt] = grammarProblems(data);
        let trials = 0;
        for (let swaps = 0; swaps < MAX_HIGH_SWAPS && bestProblems > 0 && trials < HIGH_SWAP_TRIALS; swaps++) {
            let improved = false;
            const tried = new Set();
            for (const problemAt of problemsAt.slice(0, 16)) {
                for (let at = Math.max(0, problemAt - SHIFT_SWAP_LOOKBACK); at <= problemAt && at < best.length; at++) {
                    const byte = best[at], swapped = highSwapped(byte);
                    if (tried.has(at) || swapped === null) continue;
                    if (byte & 0x80 && at < problemAt - HIGH_SWAP_LOOKBACK) continue;
                    // An SI or SO is not put back where many copies received the byte and none as that: an "O" they
                    // all agree on is an operand (CBS 1984-01-02's Hollywood Hotline: all 133 copies read 0x4F, and as
                    // SI it ran the page's drawing code out as text)
                    if (!(byte & 0x80) && ruledOut && ruledOut(at, swapped)) continue;
                    tried.add(at);
                    if (++trials > HIGH_SWAP_TRIALS) break;
                    const trial = [...best];
                    trial[at] = swapped;
                    const [severe, problems, , at2] = grammarProblems(trial);
                    if (severe <= bestSevere && bestProblems - problems >= Math.max(HIGH_SWAP_MIN_GAIN, bestProblems / 4) &&
                        problems <= Math.max(HIGH_SWAP_LEFT, bestProblems / 20)) {
                        best = trial; bestSevere = severe; bestProblems = problems; problemsAt = at2; improved = true;
                        break;
                    }
                }
                if (improved || trials > HIGH_SWAP_TRIALS) break;
            }
            if (!improved) break;
        }
        return best;
    };

    /**
     * JS-only: SO and SI read with bits 5 and 4 swapped are 0x16 and 0x17, which pass parity but are no NAPLPS control
     * at all, so the shift is lost and the drawing code after it runs out as text (KWTV 1985-03-20's Playhouse Video
     * ad: both copies read the SO before its background and its texture as 0x16, and the page came out black under
     * lines of code). Each is put back where that leaves
     * the grammar next to no worse off (code read as text breaks no rule, so it may find a flaw it couldn't see before).
     */
    const SHIFTS_MAX_SEVERE = 5;
    const repairMisreadShifts = (data) => {
        // All of them at once first: an SO and the SI after it are often misread together, and one alone looks no better
        const at16 = [];
        data.forEach((byte, at) => { if ((byte & 0x7F) === 0x16 || (byte & 0x7F) === 0x17) at16.push(at); });
        if (at16.length > 1) {
            const [severeBefore, problemsBefore] = grammarProblems(data), all = [...data];
            for (const at of at16) all[at] = withOddParity((data[at] & 0x7F) ^ 0x18);
            const [severe, problems] = grammarProblems(all);
            if (severeBefore < SHIFTS_MAX_SEVERE && severe <= severeBefore && problems <= problemsBefore + at16.length) return all;
        }
        let best = data, bestSevere = -1, bestProblems = 0;
        for (let at = 0; at < data.length; at++) {
            const value = data[at] & 0x7F;
            if (value !== 0x16 && value !== 0x17) continue;
            if (bestSevere < 0) [bestSevere, bestProblems] = grammarProblems(data);
            if (bestSevere >= SHIFTS_MAX_SEVERE) break;             // no page of NAPLPS (or none that can be judged)
            const trial = [...best];
            trial[at] = withOddParity(value ^ 0x18);
            const [severe, problems] = grammarProblems(trial);
            if (severe <= bestSevere && problems <= bestProblems + 1) { best = trial; bestSevere = severe; bestProblems = problems; }
        }
        return best;
    };

    /**
     * JS-only: a run of drawing code drawn as text: an operand "O" misread as SI (0x4F as 0x8F, bits 7 and 6 swapped),
     * an SO misread as another control or as "N", or an SO lost in a hole. The next shift is then an SI where an SO
     * would be due. Read as drawing code, such a run is good code from end to end, which words never are: the shift
     * is put right where the run's characters go and the grammar finds next to nothing wrong with it instead (KWTV
     * 1985-03-20's Wherehouse charts: a screen of code over the list of titles).
     */
    const SPILL_MIN = 24, SPILL_TRIALS = 24, SPILL_PER_PROBLEM = 100, SPILL_PROBLEM_COST = 40;
    const repairSpilledCode = (data, present) => {
        let best = data, [bestSevere, bestProblems, , , bestCharacters] = grammarProblems(data), trials = 0;
        const value = (at) => best[at] & 0x7F, lost = (at) => !!present && present.length > at && !present[at];
        let textFrom = -1;                                          // where the text now being read began
        for (let at = 0; at < best.length && trials < SPILL_TRIALS; at++) {
            if (value(at) === 0x0E) { textFrom = -1; continue; }
            if (value(at) === 0x1F) { textFrom = at; continue; }     // (NSR leaves the receiver reading text)
            if (value(at) !== 0x0F && !(at === best.length - 1 && textFrom >= 0)) continue;
            const from = textFrom, end = at;
            textFrom = at;
            if (from < 0 || end - from < SPILL_MIN) continue;
            // Where the code may have begun: the SI itself, then each control, "N" or hole in the run
            const starts = value(from) === 0x0F ? [[from, 0x4F]] : [];
            for (let k = from + 1; k < end - SPILL_MIN && starts.length < 8; k++) {
                if (lost(k) ? !lost(k + 1) : value(k) === 0x4E || (value(k) > 0 && value(k) < 0x20 && value(k) !== 0x0A && value(k) !== 0x0D)) starts.push([k, 0x0E]);
            }
            // The start that clears the most characters for the fewest problems: words come right before the code at times
            let chosen = null;
            for (const [k, meant] of starts) {
                // Code holds commands and next to no spaces (a space is RESET there)
                let received = 0, commands = 0, spaces = 0;
                for (let at2 = k + 1; at2 < end; at2++) {
                    if (lost(at2) || !value(at2)) continue;
                    received++;
                    if (value(at2) === 0x20) spaces++;
                    else if (value(at2) > 0x20 && value(at2) < 0x40) commands++;
                }
                if (received < SPILL_MIN || commands * 20 < received || spaces > 1 + received / 100) continue;
                if (++trials > SPILL_TRIALS) break;
                const trial = [...best];
                trial[k] = withOddParity(meant);
                const [severe, problems, , , characters] = grammarProblems(trial);
                if (severe > bestSevere || problems > bestProblems + Math.floor((end - k) / SPILL_PER_PROBLEM) ||
                    bestCharacters - characters < (end - k) * 0.6) continue;
                const worth = bestCharacters - characters - SPILL_PROBLEM_COST * problems;
                if (!chosen || worth > chosen.worth) chosen = { trial, severe, problems, characters, worth };
            }
            if (chosen) ({ trial: best, severe: bestSevere, problems: bestProblems, characters: bestCharacters } = chosen);
        }
        return best;
    };

    /**
     * JS-only: a byte of drawing code read with two neighboring bits swapped (01 for 10), which passes parity, in a
     * passage the recording's other pages share: put right where three other pages or more hold the same bytes either
     * side with the byte as the swap would have it, and none holds it as read here. Past the opening, which every
     * page shares, only a byte read as a command, or that should be one: pages made from one template do differ in
     * a color or a position, but not in that. Only for a record received a
     * few times, whose own copies can't settle it.
     */
    const SHARED_REACH = 6, SHARED_MIN_PAGES = 3, SHARED_MAX_SEEN = 3, SHARED_OPENING = 32, WORDS_NEAR = /[\x0E\x0F]|  | .* /, HOLE_NEAR = /\x00\x00/;
    const isOpcode = (byte) => (byte & 0x7F) >= 0x20 && (byte & 0x7F) <= 0x3F;
    const repairFromSharedCode = (records) => {
        const width = 2 * SHARED_REACH + 1;
        const pages = records.filter((record) => record.data && record.data.length > width && isPresentation(record.type));
        if (pages.length <= SHARED_MIN_PAGES || !pages.some((record) => record.seen <= SHARED_MAX_SEEN)) return;
        // Matched on six bytes either side, or twelve on one side where another byte near by was misread too
        const windows = [[SHARED_REACH, SHARED_REACH], [2 * SHARED_REACH, 0], [0, 2 * SHARED_REACH]];
        const holders = new Map();
        const plain = pages.map((record) => String.fromCharCode(...record.data.map((byte) => byte & 0x7F)));
        for (const text of plain) {
            const own = new Set();
            for (let i = 0; i + width <= text.length; i++) own.add(text.substr(i, width));
            for (const run of own) holders.set(run, (holders.get(run) || 0) + 1);
        }
        pages.forEach((record, index) => {
            if (record.seen > SHARED_MAX_SEEN) return;
            const text = plain[index];
            let roles = null, fixed = null;
            for (let at = 0; at < text.length; at++) {
                if (record.present && record.present.length && !record.present[at]) continue;
                const byte = record.data[at];
                for (const [back, ahead] of windows) {
                    if (at < back || at + ahead >= text.length || holders.get(text.substr(at - back, width)) > 1) continue;
                    const before = text.substr(at - back, back), after = text.substr(at + 1, ahead);
                    if (HOLE_NEAR.test(before + after)) continue;
                    if (at >= SHARED_OPENING && WORDS_NEAR.test(before + after)) continue;
                    let put = -1;
                    for (let bit = 0; bit < 7 && put < 0; bit++) {
                        if (((byte >> bit) & 1) === ((byte >> (bit + 1)) & 1)) continue;
                        const swapped = byte ^ (3 << bit);
                        if ((at >= SHARED_OPENING || back !== ahead) && !isOpcode(byte) && !isOpcode(swapped)) continue;
                        if ((holders.get(before + String.fromCharCode(swapped & 0x7F) + after) || 0) >= SHARED_MIN_PAGES) put = swapped;
                    }
                    if (put < 0) continue;
                    if (!roles) roles = readRoles(record.data);
                    if (roles[at] === ROLE_TEXT) break;
                    if (!fixed) fixed = [...record.data];
                    fixed[at] = put;
                    break;
                }
            }
            if (fixed) record.data = fixed;
        });
    };

    /**
     * JS-only: two bytes of one packet misread in the same bits cancel out in its suffix check, so a copy can pass
     * every check, be kept as intact, and hold both. Where another copy of the record, vouched for too, differs from
     * it at just such a pair, the two readings are judged by the code of the recording's other pages: the one more
     * of whose short runs they hold is taken (KWTV 1985-03-20's EVTV cassette: its intact copy read the RECTANGLE
     * that paints the background as "Q", 0x51 for 0x31, and a color's 0x3C as 0x5C, and the page came out black).
     */
    const PAIR_REACH = 28, PAIR_RUN = 4, PAIR_MIN_LEAD = 2, PAIR_MAX_SEEN = 7;
    const settleCancelledPairs = (records, entryOf) => {
        const eligible = (record) => record.data && record.data.length && isPresentation(record.type) && !record.flags.caption;
        let holders = null;
        const plainRun = (data, from) => String.fromCharCode(...data.slice(from, from + PAIR_RUN).map((byte) => byte & 0x7F));
        for (const record of records) {
            const entry = entryOf.get(record);
            if (!eligible(record) || !entry || !entry.kept_intact || entry.intactDisagree || !entry.spareCopies || record.seen > PAIR_MAX_SEEN) continue;
            for (const [other, otherPresent] of entry.spareCopies) {
                if (other.length !== record.data.length) continue;
                const differing = [];
                for (let at = 0; at < other.length; at++) if (other[at] !== record.data[at] && otherPresent[at] === 2) differing.push(at);
                for (let k = 0; k + 1 < differing.length; k++) {
                    const p = differing[k], q = differing[k + 1];
                    if (q - p >= PAIR_REACH || (record.data[p] ^ other[p]) !== (record.data[q] ^ other[q])) continue;
                    if (!holders) {
                        holders = new Map();
                        for (const page of records) {
                            if (!eligible(page)) continue;
                            const own = new Set();
                            for (let at = 0; at + PAIR_RUN <= page.data.length; at++) own.add(plainRun(page.data, at));
                            for (const run of own) holders.set(run, (holders.get(run) || 0) + 1);
                        }
                    }
                    const trial = [...record.data];
                    trial[p] = other[p]; trial[q] = other[q];
                    // (a run of the record's own is held once by the record itself)
                    const known = (data, self) => {
                        let count = 0;
                        for (const at of [p, q]) {
                            for (let from = Math.max(0, at - PAIR_RUN + 1); from <= at && from + PAIR_RUN <= data.length; from++) {
                                if ((holders.get(plainRun(data, from)) || 0) > self) count++;
                            }
                        }
                        return count;
                    };
                    if (known(trial, 0) - known(record.data, 1) < PAIR_MIN_LEAD) continue;
                    const [severeBefore, problemsBefore] = grammarProblems(record.data), [severe, problems] = grammarProblems(trial);
                    if (severe > severeBefore || problems > problemsBefore) continue;
                    record.data = trial;
                    k++;
                }
            }
        }
    };

    /**
     * JS-only: a page opens by filling the screen: a point, one or two colors, and a RECTANGLE of the screen's size,
     * which a recording's pages write in a handful of ways. Where a page holds none of them near its start but one
     * with a single byte misread, that byte is put right (it is the page's whole background).
     */
    const BACKGROUND_WITHIN = 64, BACKGROUND_MIN_PAGES = 3, BACKGROUND_FORM = /\x0F\x0E\$[@-\x7F]{3}(?:<[@-\x7F]{1,4}){1,2}(?:#[@-\x7F])?(1[@-\x7F]{3}\$)/;
    const repairBackgroundFill = (records) => {
        const forms = new Map(), without = [];
        for (const record of records) {
            if (!record.data || record.data.length < BACKGROUND_WITHIN || !isPresentation(record.type) || record.flags.caption) continue;
            const text = String.fromCharCode(...record.data.slice(0, BACKGROUND_WITHIN).map((byte) => byte & 0x7F));
            const found = BACKGROUND_FORM.exec(text);
            if (found) forms.set(found[1], (forms.get(found[1]) || 0) + 1);
            else without.push([record, text]);
        }
        const usual = [...forms].filter(([, pages]) => pages >= BACKGROUND_MIN_PAGES).map(([form]) => form);
        for (const [record, text] of without) {
            if (usual.some((form) => text.includes(form))) continue;
            const fixes = [];
            for (const form of usual) {
                for (let from = 0; from + form.length <= text.length; from++) {
                    let at = -1, wrong = 0;
                    for (let k = 0; k < form.length && wrong < 2; k++) if (text[from + k] !== form[k]) { wrong++; at = k; }
                    if (wrong !== 1) continue;
                    // The page must then open as the others do
                    if (BACKGROUND_FORM.test(text.slice(0, from) + form + text.slice(from + form.length))) fixes.push([from + at, form.charCodeAt(at)]);
                }
            }
            if (fixes.length !== 1) continue;
            const [at, value] = fixes[0];
            if (record.present && record.present.length && !record.present[at]) continue;
            record.data = [...record.data];
            record.data[at] = withOddParity(value);
        }
    };

    /**
     * JS-only: a byte the whole recording tends to misread one way (WIVB's tape reads 0x58 as 0x28, LINE, again
     * and again) is put back where every copy of a record misread it alike: just before a grammar problem, a PDI
     * opcode the recording usually confuses with an operand byte is tried as that operand, and kept when it takes
     * the problem away and adds no severe one.
     */
    const CONFUSION_MIN_COUNT = 8, CONFUSION_REACH = 24, MAX_CONFUSION_TRIALS = 32, CONFUSION_TEXT_SLACK = 0;
    const repairByConfusions = (data, present, partners) => {
        let best = data, [bestSevere, bestProblems, , problemsAt, bestCharacters] = grammarProblems(data);
        if (!bestProblems) return data;
        const tried = new Set();
        let trials = 0;
        for (let k = 0; k < problemsAt.length && trials < MAX_CONFUSION_TRIALS && bestProblems > 0; k++) {
            const problemAt = problemsAt[k];
            let fixed = false;
            for (let position = problemAt; position >= Math.max(0, problemAt - CONFUSION_REACH) && !fixed; position--) {
                if (tried.has(position) || (present && present[position] === 0)) continue;
                // Only a PDI opcode misread from an operand byte, or the other way round: the opcode cuts a figure
                // short and sends the rest of its operands to another command, the operand runs one figure on into the
                // next (WIVB's 0x24, POINT SET, read as 0x64), and the grammar sees both; it can't judge other
                // readings (text, controls) as well. Never RESET (0x20): it clears the screen and the state
                const value = best[position] & 0x7F, opcode = value >= 0x20 && value <= 0x3F;
                if (value < 0x20) continue;
                const list = (partners.get(value) || []).filter(([partner]) => (opcode ? partner >= 0x40 : partner > 0x20 && partner <= 0x3F));
                if (!list.length) continue;
                tried.add(position);
                for (const [partner] of list.slice(0, 2)) {
                    if (trials++ >= MAX_CONFUSION_TRIALS) break;
                    const trial = [...best];
                    trial[position] = withOddParity(partner);
                    const [severe, problems, , , characters] = grammarProblems(trial);
                    // ... and the text stays: a repair that loses characters has turned text into figure data
                    if (severe <= bestSevere && problems < bestProblems && characters >= bestCharacters - CONFUSION_TEXT_SLACK) {
                        best = trial; bestSevere = severe; bestProblems = problems; bestCharacters = characters; fixed = true;
                        break;
                    }
                }
            }
        }
        return best;
    };

    /**
     * JS-only: a contested byte inside a POINT SET's coordinate, which the grammar can't judge (any value is a
     * coordinate), is settled by the drawing: pages repeat a figure at another place (WIVB's three suns), and the
     * reading that puts the point where the figure's other copies have theirs, relative to the points either side,
     * is taken. Ten copies of the Extended Forecast read one of the middle sun's rays a few pixels low; two had it.
     */
    const MAX_MOTIF_TRIALS = 32, MOTIF_TOLERANCE = 1 / 1024;
    const pointTraceOf = (bytes) => {
        if (!grammarChecker) grammarProblems([]);
        grammarChecker.pointTrace = [];
        const [severe, problems] = grammarProblems(bytes);
        const trace = grammarChecker.pointTrace;
        grammarChecker.pointTrace = null;
        return [trace, severe, problems];
    };
    /** Whether the point at `k` sits, relative to its neighbors, where another copy of the figure puts it. */
    const inMotif = (points, k) => {
        if (k < 1 || k + 1 >= points.length) return null;
        const near = (a, b) => Math.abs(a - b) <= MOTIF_TOLERANCE;
        for (let j = 1; j + 1 < points.length; j++) {
            if (j === k) continue;
            const dx = points[j][0] - points[k][0], dy = points[j][1] - points[k][1];
            if (Math.abs(dx) < MOTIF_TOLERANCE && Math.abs(dy) < MOTIF_TOLERANCE) continue;
            if (near(points[j - 1][0] - points[k - 1][0], dx) && near(points[j - 1][1] - points[k - 1][1], dy) &&
                near(points[j + 1][0] - points[k + 1][0], dx) && near(points[j + 1][1] - points[k + 1][1], dy)) return true;
        }
        return false;
    };
    const settleContestedByMotif = (data, contested) => {
        let [trace, bestSevere, bestProblems] = pointTraceOf(data);
        if (trace.length < 6) return data;
        let best = data, trials = 0;
        for (const [position, [, candidate]] of contested) {
            if (trials >= MAX_MOTIF_TRIALS) break;
            const index = trace.findIndex((entry) => position > entry.from && position < entry.to);
            if (index < 0 || trace[index].points.length !== 1) continue;
            const points = trace.map((entry) => entry.points[0]);
            if (inMotif(points, index) !== false) continue;
            trials++;
            const trial = [...best];
            trial[position] = candidate;
            const [trialTrace, severe, problems] = pointTraceOf(trial);
            if (trialTrace.length !== trace.length || severe > bestSevere || problems > bestProblems) continue;
            if (inMotif(trialTrace.map((entry) => entry.points[0]), index)) {
                best = trial; trace = trialTrace; bestSevere = severe; bestProblems = problems;
            }
        }
        return best;
    };

    /**
     * JS-only: a word whose letters the copies read differently is settled by the recording's own vocabulary, the
     * words its pages show where every copy agreed: of the readings the copies give ("Uovjet", "[ovjet", "Sovjet",
     * "Soviet" …), the one the recording spells elsewhere is taken ("Soviet officials" on the same page). Only
     * letters are swapped for letters, so the page's layout can't change; a word no reading of which is in the
     * vocabulary is left as voted.
     */
    const WORD_MIN_LETTERS = 3, WORD_MAX_CONTESTED = 4, WORD_MAX_READINGS = 64;
    const isLetter = (byte) => { const c = byte & 0x7F; return (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A); };
    const wordsOf = (data, roles) => {
        const words = [];
        let start = -1;
        for (let i = 0; i <= data.length; i++) {
            const inWord = i < data.length && roles[i] === ROLE_TEXT && isLetter(data[i]);
            if (inWord && start < 0) start = i;
            if (!inWord && start >= 0) { if (i - start >= WORD_MIN_LETTERS) words.push([start, i]); start = -1; }
        }
        return words;
    };
    const spell = (data, from, to) => String.fromCharCode(...data.slice(from, to).map((byte) => byte & 0x7F)).toLowerCase();
    /**
     * JS-only: a page seen in two or three copies can carry a misread most of them share, passing every check (KDFW
     * 1989-02-18: two of three copies of Alpha-bytes' "N" read a shadow's 0x45 as 0x49, and the shadow fell off the
     * block). The drawing code of a service's pages repeats from page to page, so where a byte the copies disagreed
     * on sits in no stretch of STRETCH_BYTES that another record holds, and one of the other readings puts it in a
     * stretch two or more other records hold, that reading is taken.
     */
    const STRETCH_BYTES = 12, STRETCH_MAX_COPIES = 5, STRETCH_MIN_HOLDERS = 2, STRETCH_PARTNER_MAX_COPIES = 3, STRETCH_PARTNER_MIN_HOLDERS = 3, STRETCH_PAIR_MIN_COUNT = 8;
    const settleCodeByStretches = (records, readingsOf, partners = new Map()) => {
        const keyAt = (data, from) => String.fromCharCode(...data.slice(from, from + STRETCH_BYTES).map((byte) => byte & 0x7F));
        const holders = new Map();
        records.forEach((record, index) => {
            if (!record.data || record.data.length < STRETCH_BYTES || !isPresentation(record.type)) return;
            const own = new Set();
            for (let i = 0; i + STRETCH_BYTES <= record.data.length; i++) own.add(keyAt(record.data, i));
            for (const key of own) holders.set(key, (holders.get(key) || 0) + 1);
        });
        // The readings this recording's copies split between, wherever they did: its misreads, pair by pair
        const pairCounts = new Map();
        for (const alternatives of readingsOf.values()) {
            for (const [, readings] of alternatives) {
                const values = [...new Set(readings.map(([value]) => value).filter((value) => ODD_PARITY[value & 0xFF]).map((value) => value & 0x7F))];
                for (let a = 0; a < values.length; a++) for (let b = a + 1; b < values.length; b++) {
                    for (const [from, to] of [[values[a], values[b]], [values[b], values[a]]]) {
                        if (!pairCounts.has(from)) pairCounts.set(from, new Map());
                        pairCounts.get(from).set(to, (pairCounts.get(from).get(to) || 0) + 1);
                    }
                }
            }
        }
        const misreads = new Map(partners);
        for (const [from, tos] of pairCounts) {
            const list = [...tos].filter(([, count]) => count >= STRETCH_PAIR_MIN_COUNT).sort((x, y) => y[1] - x[1]);
            if (list.length) misreads.set(from, [...(misreads.get(from) || []), ...list]);
        }
        let changed = 0;
        // Records voted from few copies: the bytes the copies disagreed on, and where three copies or fewer stand
        // behind it, every byte, with the readings this recording's misreads make of it (its confusion partners)
        const candidates = new Map();
        for (const record of records) {
            if (!record.data || !isPresentation(record.type) || !record.copies_voted || record.copies_voted > STRETCH_MAX_COPIES) continue;
            candidates.set(record, readingsOf.get(record) || []);
        }
        for (const [record, alternatives] of candidates) {
            const own = new Set();
            for (let i = 0; i + STRETCH_BYTES <= record.data.length; i++) own.add(keyAt(record.data, i));
            const othersHolding = (data, position) => {
                let best = 0;
                for (let from = Math.max(0, position - STRETCH_BYTES + 1); from <= position && from + STRETCH_BYTES <= data.length; from++) {
                    const key = keyAt(data, from);
                    best = Math.max(best, (holders.get(key) || 0) - (own.has(key) ? 1 : 0));
                }
                return best;
            };
            let data = record.data;
            const disputed = new Map(alternatives.map(([position, readings]) => [position, readings.map(([value]) => value)]));
            const unshared = [];
            if (record.copies_voted <= STRETCH_PARTNER_MAX_COPIES && misreads.size) {
                // Where windows starting at each byte are held by another record
                const sharedFrom = [];
                for (let i = 0; i + STRETCH_BYTES <= data.length; i++) {
                    const key = keyAt(data, i);
                    sharedFrom.push((holders.get(key) || 0) - (own.has(key) ? 1 : 0) > 0);
                }
                for (let position = STRETCH_BYTES; position + STRETCH_BYTES < data.length; position++) {
                    if (disputed.has(position)) continue;
                    let shared = false;
                    for (let from = position - STRETCH_BYTES + 1; from <= position && !shared; from++) shared = sharedFrom[from];
                    // Only a lone byte the stretches around it miss: the windows just clear of it on both sides are shared
                    if (shared || !sharedFrom[position - STRETCH_BYTES] || !sharedFrom[position + 1]) continue;
                    const options = (misreads.get(data[position] & 0x7F) || []).slice(0, 3)
                        .map(([to]) => (data[position] & 0x80) | to).map((byte) => (ODD_PARITY[byte & 0xFF] ? byte : byte ^ 0x80));
                    if (options.length) unshared.push([position, options, STRETCH_PARTNER_MIN_HOLDERS]);
                }
            }
            const trials = [...[...disputed].map(([position, values]) => [position, values, STRETCH_MIN_HOLDERS]), ...unshared];
            // Only between printable bytes (operands, commands, text): a control code read in or out (SI for ETB on
            // KDFW 1989-02-04's "R") turns what follows into another kind of code, and stretches can't judge that
            const printable = (byte) => (byte & 0x7F) >= 0x20;
            // Drawing code only: text has the vocabulary to settle it, and short text repeats from page to page by
            // chance ("\x0FIn" read "Ie" from a stretch other pages share: WCBS 1985-04-14's "Puss In Boots")
            const roles = readRoles(data);
            const isCode = (position) => roles[position] !== ROLE_TEXT;
            for (const [position, values, minimum] of trials) {
                if (!printable(data[position]) || !isCode(position) || othersHolding(data, position) > 0) continue;
                let bestValue = null, bestHolders = 0;
                for (const value of values) {
                    if (value === data[position] || !ODD_PARITY[value & 0xFF] || !printable(value)) continue;
                    const trial = data.slice(Math.max(0, position - STRETCH_BYTES), position + STRETCH_BYTES);
                    trial[position - Math.max(0, position - STRETCH_BYTES)] = value;
                    const count = othersHolding(trial, position - Math.max(0, position - STRETCH_BYTES));
                    if (count > bestHolders) { bestValue = value; bestHolders = count; }
                }
                if (bestValue === null || bestHolders < minimum) continue;
                if (data === record.data) data = [...record.data];
                data[position] = bestValue;
                changed++;
            }
            // Two disputed bytes close together, each misread: neither alone completes a stretch another record
            // holds, both together can (KDFW 1989-02-18's "M": a shadow's color read wrong twice, six bytes apart)
            const open = [...disputed.keys()].filter((position) => othersHolding(data, position) === 0).sort((x, y) => x - y);
            for (let a = 0; a < open.length; a++) {
                for (let b = a + 1; b < open.length && open[b] - open[a] < STRETCH_BYTES; b++) {
                    const p = open[a], q = open[b];
                    if (othersHolding(data, p) > 0 || othersHolding(data, q) > 0) continue;
                    let best = null, bestHolders = 0;
                    for (const u of disputed.get(p)) for (const v of disputed.get(q)) {
                        if ((u === data[p] && v === data[q]) || !ODD_PARITY[u & 0xFF] || !ODD_PARITY[v & 0xFF]) continue;
                        if (!printable(u) || !printable(v) || !printable(data[p]) || !printable(data[q]) || !isCode(p) || !isCode(q)) continue;
                        const trial = [...data];
                        trial[p] = u; trial[q] = v;
                        const count = Math.min(othersHolding(trial, p), othersHolding(trial, q));
                        if (count > bestHolders) { best = [u, v]; bestHolders = count; }
                    }
                    if (!best || bestHolders < STRETCH_MIN_HOLDERS) continue;
                    if (data === record.data) data = [...record.data];
                    data[p] = best[0]; data[q] = best[1];
                    changed += 2;
                }
            }
            if (data !== record.data) { record.data = data; record.settled_by_stretches = (record.settled_by_stretches || 0) + 1; }
        }
        return changed;
    };

    /**
     * JS-only: where a page's copies split nearly evenly between two readings of a byte of drawing code, another
     * version of the same page settles it, when it holds the stretch around the byte with one reading and not the other
     * (WKYC 1983-11-22's Horoscope: five copies read the drop capital V's position "$DTH", four "$BTH", as the "L" and
     * "S" beside it and the page's next version have it; the "D" won, and the V was drawn at the foot of the page).
     */
    const SIBLING_CLOSE_RATIO = 1.5;
    const settleCloseBySiblings = (records, readingsOf) => {
        const keyAt = (data, from) => String.fromCharCode(...data.slice(from, from + STRETCH_BYTES).map((byte) => byte & 0x7F));
        const byAddress = new Map();
        for (const record of records) {
            if (!record.data || !isPresentation(record.type) || record.identity_lost) continue;
            const key = `${record.channel}/${record.address}`;
            if (!byAddress.has(key)) byAddress.set(key, []);
            byAddress.get(key).push(record);
        }
        for (const [record, alternatives] of readingsOf) {
            if (!record.data || !isPresentation(record.type) || record.identity_lost) continue;
            const siblings = (byAddress.get(`${record.channel}/${record.address}`) || []).filter((other) => other !== record);
            if (!siblings.length) continue;
            const siblingKeys = new Set();
            for (const other of siblings) for (let i = 0; i + STRETCH_BYTES <= other.data.length; i++) siblingKeys.add(keyAt(other.data, i));
            const held = (data, position) => {
                for (let from = Math.max(0, position - STRETCH_BYTES + 1); from <= position && from + STRETCH_BYTES <= data.length; from++) {
                    if (siblingKeys.has(keyAt(data, from))) return true;
                }
                return false;
            };
            const roles = readRoles(record.data);
            let data = record.data;
            for (const [position, readings] of alternatives) {
                if (position >= data.length || roles[position] === ROLE_TEXT || (data[position] & 0x7F) < 0x20) continue;
                const passing = readings.filter(([value]) => ODD_PARITY[value & 0xFF] && (value & 0x7F) >= 0x20).sort((a, b) => b[1] - a[1]);
                if (passing.length < 2 || passing[0][1] > SIBLING_CLOSE_RATIO * passing[1][1]) continue;
                if (held(data, position)) continue;
                const backed = passing.filter(([value]) => {
                    if (value === data[position]) return false;
                    const trial = data.slice(Math.max(0, position - STRETCH_BYTES), position + STRETCH_BYTES);
                    trial[position - Math.max(0, position - STRETCH_BYTES)] = value;
                    return held(trial, position - Math.max(0, position - STRETCH_BYTES));
                });
                if (backed.length !== 1) continue;
                if (data === record.data) data = [...record.data];
                data[position] = backed[0][0];
            }
            if (data !== record.data) { record.data = data; record.settled_by_siblings = (record.settled_by_siblings || 0) + 1; }
        }
    };

    /**
     * JS-only: a page caught in a copy or two, sent again under a new version number with the same drawing (the same
     * length and the same bytes nearly throughout) as a version caught many times, is put right from that version:
     * its lost packets are filled, a byte it misread is taken from the other where the bytes around it agree, and a
     * stretch put in the wrong place (its bytes are found elsewhere in the other) is replaced (WKYC 1983-11-22's
     * Horoscope, version 7 in two copies against version 0 in fourteen: "SAGITTARIUS, CAPRICORN" was drawn in the
     * middle of Scorpio, "VIRGO" at the foot of the page, and "seventeenth" read "sdvmNtmenth").
     */
    const SIBLING_MAX_COPIES = 2, SIBLING_COPY_FACTOR = 4, SIBLING_MIN_AGREEMENT = 0.8, SIBLING_CONTEXT = 6, SIBLING_MISPLACED_MIN = 12;
    const repairFromSiblings = (records) => {
        const byAddress = new Map();
        for (const record of records) {
            if (!record.data || !record.present || !isPresentation(record.type) || record.identity_lost) continue;
            const key = `${record.channel}/${record.address}`;
            if (!byAddress.has(key)) byAddress.set(key, []);
            byAddress.get(key).push(record);
        }
        const same = (a, b) => (a & 0x7F) === (b & 0x7F);
        for (const group of byAddress.values()) {
            for (const record of group) {
                const copies = record.copies_voted || record.seen || 0;
                if (copies > SIBLING_MAX_COPIES) continue;
                const { data, present } = record;
                let sibling = null, best = 0;
                for (const other of group) {
                    if (other === record || other.data.length !== data.length) continue;
                    if ((other.copies_voted || other.seen || 0) < SIBLING_COPY_FACTOR * Math.max(1, copies)) continue;
                    let shared = 0, agreeing = 0;
                    for (let i = 0; i < data.length; i++) {
                        if (!present[i] || !other.present[i]) continue;
                        shared++;
                        if (same(data[i], other.data[i])) agreeing++;
                    }
                    const agreement = shared ? agreeing / shared : 0;
                    if (shared >= data.length / 2 && agreement >= SIBLING_MIN_AGREEMENT && agreement > best) { best = agreement; sibling = other; }
                }
                if (!sibling) continue;
                const theirs = sibling.data, text = String.fromCharCode(...theirs.map((byte) => byte & 0x7F));
                const fixed = [...data], fixedPresent = [...present];
                // (a misread byte sits among others misread now and then: three more within reach are let pass)
                const agreesAround = (i) => {
                    let differing = 0;
                    for (let k = Math.max(0, i - SIBLING_CONTEXT); k <= Math.min(data.length - 1, i + SIBLING_CONTEXT); k++) {
                        if (k === i || !present[k] || !sibling.present[k]) continue;
                        if (!same(data[k], theirs[k])) differing++;
                    }
                    return differing <= 3;
                };
                // Whether a run stands elsewhere in the other version, misreads and all (seven bytes in ten)
                const standsElsewhere = (from, to) => {
                    const length = to - from;
                    for (let at = 0; at + length <= theirs.length; at++) {
                        if (at === from) continue;
                        let agreeing = 0;
                        for (let k = 0; k < length; k++) if (same(data[from + k], theirs[at + k])) agreeing++;
                        if (agreeing * 10 >= length * 7) return true;
                    }
                    return false;
                };
                let changed = 0;
                for (let i = 0; i < data.length;) {
                    if (!sibling.present[i]) { i++; continue; }
                    if (!present[i]) { fixed[i] = theirs[i]; fixedPresent[i] = 1; changed++; i++; continue; }
                    if (same(data[i], theirs[i])) { i++; continue; }
                    // A run of disagreement (through up to three bytes that agree by chance): misplaced when a part
                    // of it stands elsewhere in the other version
                    let end = i + 1, last = i;
                    while (end < data.length && end - last <= 4 && present[end] && sibling.present[end]) {
                        if (!same(data[end], theirs[end])) last = end;
                        end++;
                    }
                    end = last + 1;
                    let misplaced = false;
                    if (end - i >= SIBLING_MISPLACED_MIN) {
                        for (let from = i; from + SIBLING_MISPLACED_MIN <= end && !misplaced; from++) {
                            const window = String.fromCharCode(...data.slice(from, from + SIBLING_MISPLACED_MIN).map((byte) => byte & 0x7F));
                            misplaced = text.includes(window) || standsElsewhere(from, from + SIBLING_MISPLACED_MIN);
                        }
                    }
                    if (misplaced) {
                        for (let k = i; k < end; k++) if (!same(data[k], theirs[k])) { fixed[k] = theirs[k]; changed++; }
                    } else {
                        for (let k = i; k < end; k++) {
                            if (!same(data[k], theirs[k]) && agreesAround(k)) { fixed[k] = theirs[k]; changed++; }
                        }
                    }
                    i = end;
                }
                if (changed) { record.data = fixed; record.present = fixedPresent; record.repaired_from_sibling = changed; }
            }
        }
    };

    /**
     * JS-only: through a poor signal (KCTV 1985: a bit in twenty misread, so a third of the bytes of a packet whose
     * check failed are wrong) a byte the copies split on is often voted wrong, the right reading held by few copies
     * or none, and the wrong ones by many: what was sent shows rather in how the readings differ from it. Where under
     * half the copies hold the reading voted (and three vouched copies don't hold it three to one), the reading most
     * likely to have been sent is taken instead, when it is far likelier: each bit is taken to be misread at the
     * rate (each way) the recording misreads it where vouched copies agreed on what was sent, a reading that fails
     * parity counts with the rest, and a reading failing parity that no byte sent could be (0x55, 0xFF: the clock
     * run-in, a lost signal) counts for none. (The ExtraVision index's first bullet: 20 copies read 0x42, 7 0xC2, 5
     * 0x41 and 3 each 0x44 and 0x45; "B" with its parity won, and the bullet's arc became a red disc over the page.)
     * A copy whose packet's check passed counts apart, as one that misreads far less often.
     */
    const LIKELY_MIN_READS = 20000, LIKELY_GARBAGE = 0.1, LIKELY_MARGIN = 8, LIKELY_MIN_COPIES = 8, LIKELY_VOUCHED_WRONG = 0.05;
    const settleByLikelihood = (records, readingsOf, votedOf) => {
        const up = new Float64Array(8), down = new Float64Array(8), ones = new Float64Array(8), zeros = new Float64Array(8);
        let reads = 0;
        const ignored = (value) => value === 0x55 || value === 0xFF;
        for (const alternatives of readingsOf.values()) {
            for (const [, readings, vouched] of alternatives) {
                if (!vouched || vouched.length !== 1) continue;
                const [sent, vouchedWeight] = vouched[0];
                if (vouchedWeight < 3 * 255 || !ODD_PARITY[sent & 0xFF]) continue;
                for (const [value, weight] of readings) {
                    if (ignored(value)) continue;
                    const n = (value === sent ? weight - vouchedWeight : weight) / 255;
                    if (n <= 0) continue;
                    reads += n;
                    for (let bit = 0; bit < 8; bit++) {
                        const s = (sent >> bit) & 1, r = (value >> bit) & 1;
                        if (s) { ones[bit] += n; if (!r) down[bit] += n; } else { zeros[bit] += n; if (r) up[bit] += n; }
                    }
                }
            }
        }
        if (reads < LIKELY_MIN_READS) return;
        const clamp = (rate) => Math.min(0.3, Math.max(0.002, rate));
        // log P(read bit | sent bit) for each bit, sent, read
        const table = [];
        for (let bit = 0; bit < 8; bit++) {
            const u = clamp(up[bit] / Math.max(1, zeros[bit])), d = clamp(down[bit] / Math.max(1, ones[bit]));
            table.push([[1 - u, u], [d, 1 - d]]);
        }
        const likelihood = (sent, value) => {
            let p = 1;
            for (let bit = 0; bit < 8; bit++) p *= table[bit][(sent >> bit) & 1][(value >> bit) & 1];
            return Math.log((1 - LIKELY_GARBAGE) * p + LIKELY_GARBAGE / 256);
        };
        // A copy whose packet's check vouched for the byte misread it far less often (one time in twenty is taken,
        // where the copies are in doubt): its reading counts apart from the rest
        const VOUCHED_RIGHT = Math.log(1 - LIKELY_VOUCHED_WRONG), VOUCHED_WRONG = Math.log(LIKELY_VOUCHED_WRONG / 127);
        const score = (sent, readings, vouched) => {
            let total = 0;
            for (const [value, weight] of readings) {
                if (ignored(value)) continue;
                let n = weight / 255;
                if (vouched) for (const [held, heldWeight] of vouched) if (held === value) n -= heldWeight / 255;
                if (n > 0) total += n * likelihood(sent, value);
            }
            if (vouched) for (const [value, weight] of vouched) total += (weight / 255) * (value === sent ? VOUCHED_RIGHT : VOUCHED_WRONG);
            return total;
        };
        for (const [record, alternatives] of readingsOf) {
            if (!record.data || !isPresentation(record.type) || record.identity_lost) continue;
            const voted = votedOf.get(record);
            let data = null;
            for (const [position, readings, vouched] of alternatives) {
                if (position >= record.data.length) continue;
                const current = record.data[position];
                // Only where the vote went to the reading most copies hold among those passing parity (and most of the
                // vouched ones, where two or more hold one): a reading a
                // repair put in its place read the code around it, and one the vote's own rules preferred (a swap of
                // bits 7 and 6 the copies make again and again, vouched ones too) knew of a misreading this can't
                // tell from the signal's noise (CBS 1990-03-23: the NewsCaps banner's SET POLYGON, put right from
                // "W", would be taken back, and its "A" lost)
                const repaired = !voted || voted[position] !== current;
                if (repaired && !vouched) continue;
                if (!repaired && vouched) {
                    let top = null, topWeight = 0;
                    for (const [value, weight] of vouched) if (weight > topWeight) { top = value; topWeight = weight; }
                    if (top !== current && topWeight >= 2 * 255) continue;
                }
                let passingBest = 0;
                for (const [value, weight] of readings) if (ODD_PARITY[value & 0xFF] && value !== current) passingBest = Math.max(passingBest, weight);
                let total = 0, held = 0;
                for (const [value, weight] of readings) { if (ignored(value)) continue; total += weight; if (value === current) held = weight; }
                if (total < LIKELY_MIN_COPIES * 255 || held * 2 >= total || (!repaired && passingBest > held)) continue;
                if (vouched) {
                    let mine = 0, others = 0;
                    for (const [value, weight] of vouched) { if (value === current) mine = weight; else others = Math.max(others, weight); }
                    if (mine >= 3 * 255 && mine >= 3 * others) continue;
                }
                // The readings sent most likely: one received with parity right, or one bit from one received with it wrong
                const candidates = new Set();
                for (const [value] of readings) {
                    if (ignored(value)) continue;
                    if (ODD_PARITY[value & 0xFF]) candidates.add(value);
                    else for (let bit = 0; bit < 8; bit++) candidates.add(value ^ (1 << bit));
                }
                let best = current, bestScore = score(current, readings, vouched);
                const currentScore = bestScore;
                for (const candidate of candidates) {
                    if (candidate === current || !ODD_PARITY[candidate & 0xFF]) continue;
                    const candidateScore = score(candidate, readings, vouched);
                    if (candidateScore > bestScore) { best = candidate; bestScore = candidateScore; }
                }
                if (best === current || bestScore - currentScore < LIKELY_MARGIN) continue;
                // ... and never to or from a control code: one changes how everything after it is read, which a few
                // bits' likelihood can't vouch for (WBBM 1984-12-20: an APB that 16 copies read as CS, parity failing,
                // taken for APS, whose two bytes of position swallowed the ARCO logo's lettering)
                // control codes: only a position-format effector (APB..APR) may come in,
                // and never in place of another control code (APB read as APS on WBBM 1984)
                if ((current & 0x7F) < 0x20) continue;
                if ((best & 0x7F) < 0x20 && ((best & 0x7F) < 0x08 || (best & 0x7F) > 0x0D)) continue;
                // (a repair's reading is taken back only for one three vouched copies hold three to one, and not one
                // with bits 7 and 6, or 6 and 5, swapped, the misreadings the repairs are for: the index of August 25,
                // whose first bullet took the "B" of the index of August 26 for its own vouched "@")
                if (repaired) {
                    const swap = (best ^ current) & 0xFF;
                    let mine = 0, theirs = 0;
                    for (const [value, weight] of vouched) { if (value === current) mine = weight; if (value === best) theirs = weight; }
                    // (nor between two letters or digits, which the vocabulary settled: CBS 1990-03-23's "last page")
                    const alnum = (value) => /[0-9A-Za-z]/.test(String.fromCharCode(value & 0x7F));
                    if (swap === 0xC0 || swap === 0x60 || theirs < 3 * 255 || theirs < 3 * mine || (alnum(best) && alnum(current))) continue;
                }
                // ... never against more vouched copies: a misreading the signal makes again and again outweighs the
                // reading sent however unlikely each is taken to be (KCTV 1985 page 027: "5" vouched by 8 copies and
                // held by 8 more, against "U" vouched by 3 and held by 19, its stripes drawn across the AT&T ad)
                if (vouched) {
                    let mine = 0, theirs = 0;
                    for (const [value, weight] of vouched) { if (value === current) mine = weight; if (value === best) theirs = weight; }
                    if (mine > theirs) continue;
                }
                if (!data) data = [...record.data];
                data[position] = best;
            }
            if (data) {
                let changed = 0;
                for (let i = 0; i < data.length; i++) if (data[i] !== record.data[i]) changed++;
                record.data = data;
                record.settled_by_likelihood = changed;
            }
        }
    };

    /**
     * JS-only: a byte the copies split on, where most of them hold some other reading than the one voted, is taken
     * from the pages drawn from the same template, where they hold the bytes around it and settled the byte itself
     * (KCTV 1985's "Stay tuned" pages, caught some sixty times each through a signal that misread one byte in six:
     * the TEXTURE command before the ExtraVision lettering of page 028 came in as "#" once, against 18 copies reading
     * "c" and 16 "#" with the parity bit wrong, and two whose checks passed reading two other bytes; one of these won,
     * and the lettering was never drawn. Pages 029, 039, 046 and others hold the same drawing, and there the vouched
     * copies agreed on "#".) The reading taken must be one this page's copies support: received by a copy, or one bit
     * from readings that failed parity, a quarter of the copies at least.
     */
    const TEMPLATE_ANCHOR = 8, TEMPLATE_REACH = 16, TEMPLATE_CHECK = 24, TEMPLATE_MIN_CHECKED = 12, TEMPLATE_AGREEMENT = 0.85;
    const TEMPLATE_MIN_SIBLINGS = 2, TEMPLATE_MIN_VOUCHED = 3, TEMPLATE_SOURCE_VOUCHED = 2, TEMPLATE_DOMINANCE = 3, TEMPLATE_MIN_SUPPORT = 0.25, TEMPLATE_MIN_COPIES = 3;
    const settleByTemplate = (records, readingsOf, votedOf) => {
        // Where each record's vote is in doubt: the reading voted is held by under half the copies that received the
        // byte, and the vouched copies (where any) don't hold it three to one with three copies at least (on page 054
        // two vouched copies read the "@" of the eye's ARC "D" against 40 more reading "A" and "B" with parity wrong).
        // As the source of a reading for another page, a byte two vouched copies hold, more than hold any other, is
        // settled enough
        const doubt = new Map(), shaky = new Map();
        for (const [record, alternatives] of readingsOf) {
            if (!record.data || !isPresentation(record.type) || record.identity_lost) continue;
            const doubtful = new Map(), unsettled = new Set();
            for (const [position, readings, vouched] of alternatives) {
                if (position >= record.data.length) continue;
                const value = record.data[position];
                let total = 0, held = 0;
                for (const [reading, weight] of readings) { total += weight; if (reading === value) held = weight; }
                if (held * 2 >= total) continue;
                let mine = 0, others = 0;
                if (vouched) for (const [reading, weight] of vouched) { if (reading === value) mine = weight; else others = Math.max(others, weight); }
                const dominant = mine >= TEMPLATE_DOMINANCE * others;
                if (!(mine > others && mine >= TEMPLATE_SOURCE_VOUCHED * 255)) unsettled.add(position);
                if (total < TEMPLATE_MIN_COPIES * 255 || (dominant && mine >= TEMPLATE_MIN_VOUCHED * 255)) continue;
                doubtful.set(position, readings);
            }
            if (doubtful.size) doubt.set(record, doubtful);
            if (unsettled.size) shaky.set(record, unsettled);
        }
        if (!doubt.size) return;
        const settledAt = (record, position) => {
            const doubtful = doubt.get(record);
            return !doubtful || !doubtful.has(position);
        };
        const sourceAt = (record, position) => {
            const unsettled = shaky.get(record);
            return !unsettled || !unsettled.has(position);
        };
        const keyAt = (data, from) => String.fromCharCode(...data.slice(from, from + TEMPLATE_ANCHOR).map((byte) => byte & 0x7F));
        // A run of TEMPLATE_ANCHOR settled bytes, starting at `from`
        const anchorAt = (record, from) => {
            if (from < 0 || from + TEMPLATE_ANCHOR > record.data.length) return false;
            for (let k = from; k < from + TEMPLATE_ANCHOR; k++) if (!settledAt(record, k) || record.data[k] === 0) return false;
            return true;
        };
        // The anchors near each doubtful byte (the nearest settled run before it and after it)
        const wanted = new Map();
        const plans = [];
        for (const [record, doubtful] of doubt) {
            for (const position of doubtful.keys()) {
                const anchors = [];
                for (let from = position - TEMPLATE_ANCHOR; from >= position - TEMPLATE_REACH - TEMPLATE_ANCHOR; from--) {
                    if (anchorAt(record, from)) { anchors.push(from); break; }
                }
                for (let from = position + 1; from <= position + TEMPLATE_REACH; from++) {
                    if (anchorAt(record, from)) { anchors.push(from); break; }
                }
                if (!anchors.length) continue;
                plans.push([record, position, anchors]);
                for (const from of anchors) wanted.set(keyAt(record.data, from), null);
            }
        }
        if (!plans.length) return;
        for (const record of records) {
            if (!record.data || !isPresentation(record.type) || record.identity_lost) continue;
            for (let i = 0; i + TEMPLATE_ANCHOR <= record.data.length; i++) {
                const key = keyAt(record.data, i);
                if (!wanted.has(key)) continue;
                let list = wanted.get(key);
                if (!list) wanted.set(key, list = []);
                if (list.length < 64) list.push([record, i]);
            }
        }
        const same = (a, b) => (a & 0x7F) === (b & 0x7F);
        const changes = new Map(), resolved = new Map();
        for (const [record, position, anchors] of plans) {
            const data = record.data, votes = new Map(), seenRecords = new Set(), votedBy = new Map();
            for (const from of anchors) {
                for (const [other, at] of wanted.get(keyAt(data, from)) || []) {
                    if (other === record || other.channel !== record.channel || seenRecords.has(other)) continue;
                    const aligned = at + position - from;
                    if (aligned < 0 || aligned >= other.data.length || !sourceAt(other, aligned)) continue;
                    // The bytes around agree, where both settled them, nearly throughout
                    let checked = 0, agreeing = 0;
                    for (let k = -TEMPLATE_CHECK; k <= TEMPLATE_CHECK; k++) {
                        const mine = position + k, theirs = aligned + k;
                        if (!k || mine < 0 || theirs < 0 || mine >= data.length || theirs >= other.data.length) continue;
                        if (!settledAt(record, mine) || !sourceAt(other, theirs)) continue;
                        checked++;
                        if (same(data[mine], other.data[theirs])) agreeing++;
                    }
                    if (checked < TEMPLATE_MIN_CHECKED || agreeing < TEMPLATE_AGREEMENT * checked) continue;
                    seenRecords.add(other);
                    const value = other.data[aligned];
                    votes.set(value, (votes.get(value) || 0) + 1);
                    votedBy.set(value, Math.max(votedBy.get(value) || 0, other.seen || 0));
                }
            }
            if (!votes.size) continue;
            let best = null, bestCount = 0, second = 0;
            for (const [value, count] of votes) {
                if (count > bestCount) { second = bestCount; best = value; bestCount = count; } else second = Math.max(second, count);
            }
            // (one page alone will do, where it was caught as often as this one at least and no other disagrees: KCTV
            // 1985's Colorful Ideas answers, caught six times, whose TEXT command before the title three copies read
            // three ways, and whose question page, caught nine times, holds it)
            const lone = bestCount === 1 && !second && votes.size === 1 && (votedBy.get(best) || 0) >= (record.seen || 0);
            if ((bestCount < TEMPLATE_MIN_SIBLINGS && !lone) || bestCount < TEMPLATE_DOMINANCE * second) continue;
            if (!resolved.has(record)) resolved.set(record, new Set());
            if (best === data[position]) { resolved.get(record).add(position); continue; }
            // This page's copies support the reading
            const readings = doubt.get(record).get(position);
            let total = 0, support = 0;
            for (const [reading, weight] of readings) {
                total += weight;
                if (reading === best) support += weight;
                else if (!ODD_PARITY[reading & 0xFF] && reading !== 0xFF && countSetBits((reading ^ best) & 0xFF) === 1) support += weight;
            }
            if (support < TEMPLATE_MIN_SUPPORT * total) continue;
            // (a swap of bits 7 and 6, or 6 and 5, that a repair made where the code around called for it stands:
            // CBS 1990-03-23's NewsCaps banner, its SET POLYGON put right from "W" as the other NewsCaps pages read it)
            const voted = votedOf.get(record), swap = (best ^ data[position]) & 0xFF;
            if (voted && voted[position] !== data[position] && (swap === 0xC0 || swap === 0x60)) continue;
            resolved.get(record).add(position);
            if (!changes.has(record)) changes.set(record, []);
            changes.get(record).push([position, best]);
        }
        // A run of bytes in doubt side by side is taken from the template whole or not at all, where a command is
        // put in or taken out: half a command put right reads worse than none (the Colorful Ideas answers: the TEXT command's code taken, its first operand
        // left as three copies read it, a control code, and the page's text was drawn as large as the screen)
        for (const [record, list] of changes) {
            const doubtful = doubt.get(record), done = resolved.get(record);
            const whole = list.filter(([position, value]) => {
                if (!isCommandColumn(value) && !isCommandColumn(record.data[position])) return true;
                for (let at = position - 1; doubtful.has(at); at--) if (!done.has(at)) return false;
                for (let at = position + 1; doubtful.has(at); at++) if (!done.has(at)) return false;
                return true;
            });
            if (!whole.length) continue;
            const data = [...record.data];
            for (const [position, value] of whole) data[position] = value;
            record.data = data;
            record.settled_by_template = whole.length;
        }
    };

    /**
     * JS-only: where the record holds a reading most copies didn't (a rule or a repair chose it over the vote), the
     * copies that did hold it are the ones that read that stretch right, and the bytes around are taken as they read
     * them. Through a poor stretch of signal some copies misread a run of bytes together (CBS 1986-10-01's index: of
     * the ExtraVision HEADLINES ribbon's lettering, a line's end "41 57 57 41" came in as "41 57 27 42" in 21 copies;
     * the "27", no operand, was put right to "57" from the 13 copies that read it so, but the "42" beside it, which
     * those copies' packets that passed their checks read "41" four times to two, stayed, and the line ran up through
     * the CBS eye.) A byte is taken as those copies read it where their checks vouch for it, three copies at least,
     * two to one, and it passes parity; a copy counts only where it agrees with the record on three quarters of the
     * bytes around.
     */
    const CREDIBLE_MIN_COPIES = 8, CREDIBLE_REACH = 6, CREDIBLE_WINDOW = 24, CREDIBLE_LOCAL_AGREEMENT = 0.75, CREDIBLE_MIN_HOLDERS = 3, CREDIBLE_DOMINANCE = 2, CREDIBLE_SIGNAL = 0.95;
    /**
     * JS-only: a record received only once or twice and never intact, under an address no well-received record holds,
     * whose copies carry nothing but another record's bytes (every block of theirs a suffix check vouched for found, a
     * packet's worth at a time, in a record of the same channel and version seen four times as often or more), is that
     * record's page sent under another address, and takes its bytes: its own copies, with packets lost, out of place or
     * misread, would draw it in pieces (WBBM 1984-12-20 page 107: two damaged copies of page 100's "TELETEXT is Color!"
     * crayons, one with a packet's worth of bytes too many, one with its last half placed 432 bytes late, voted into
     * two TELETEXT titles, a black band across the bottom and no crayons).
     */
    const TWIN_MAX_SEEN = 2, TWIN_RATIO = 4, TWIN_BLOCK = 28, TWIN_MIN_BLOCKS = 8, TWIN_BLOCK_AGREEMENT = 0.8,
        TWIN_ALL_BLOCKS = 0.75, NEAR_TWIN_MAX_SEEN = 16, NEAR_TWIN_RATIO = 8, NEAR_TWIN_TAIL = 8, NEAR_TWIN_RUN = 3,
        NEAR_TWIN_SHARE = 0.02, NEAR_TWIN_TEXT_SPAN = 500;
    /**
     * A version no copy brought whole, caught a few times while another version of the page was on the air before
     * and after it, and that reads byte for byte as that version once its gaps are filled, is that version with its
     * header misread (WKYC 1983-10-28: P004 and P018 "v7", two partial copies each between 21 and 25 copies of
     * v0). foldMisreadVersions cannot tell it while its copies are half lost; by the end its bytes say it.
     */
    const MISREAD_VERSION_LATE_MAX_SEEN = 3, MISREAD_VERSION_LATE_RATIO = 8, MISREAD_VERSION_LATE_MIN_MAIN = 12,
        MISREAD_VERSION_LATE_AGREEMENT = 0.96;
    const MISREAD_VERSION_FAR_RATIO = 20, MISREAD_VERSION_FAR_BLOCKS = 0.5, MOVED_MAX_PACKETS = 16;
    /** Share of a record's blocks (a packet's length, three quarters received) found in another, in place or moved by whole packets. */
    const blocksFoundMoved = (rare, main) => {
        const usable = (record, i) => !(record.present && record.present.length) || !!record.present[i];
        const slips = [0];
        for (let k = 1; k <= MOVED_MAX_PACKETS; k++) slips.push(27 * k, -27 * k, 28 * k, -28 * k);
        let judged = 0, found = 0;
        for (let b = 0; b < rare.data.length; b += 27) {
            const end = Math.min(b + 27, rare.data.length);
            let held = 0;
            for (let i = b; i < end; i++) if (usable(rare, i)) held++;
            if (held < 20) continue;
            judged++;
            for (const slip of slips) {
                let seen = 0, agreed = 0;
                for (let i = b; i < end; i++) {
                    const j = i + slip;
                    if (!usable(rare, i) || j < 0 || j >= main.data.length || !usable(main, j)) continue;
                    seen++;
                    if ((rare.data[i] & 0x7F) === (main.data[j] & 0x7F)) agreed++;
                }
                if (seen >= 20 && agreed >= seen * 0.9) { found++; break; }
            }
        }
        return judged >= 4 ? found / judged : 0;
    };
    const dropMisreadVersions = (records) => {
        const byName = new Map();
        for (const record of records) {
            if (!record.data || !record.data.length || record.message || record.identity_lost || !isPresentation(record.type)) continue;
            const key = `${record.channel},${record.address},${record.edition || 1}`;
            if (!byName.has(key)) byName.set(key, []);
            byName.get(key).push(record);
        }
        const dropped = new Set();
        for (const list of byName.values()) {
            if (list.length < 2) continue;
            for (const rare of list) {
                if (rare.intact_n || (rare.seen || 0) > MISREAD_VERSION_LATE_MAX_SEEN) continue;
                const main = list.find((other) => other !== rare && other.version !== rare.version && !dropped.has(other) &&
                    other.seen >= Math.max(MISREAD_VERSION_LATE_MIN_MAIN, MISREAD_VERSION_LATE_RATIO * (rare.seen || 1)) &&
                    rare.first >= other.first && rare.last <= other.last &&
                    Math.abs(other.data.length - rare.data.length) <= other.data.length * 0.02);
                if (!main) continue;
                let judged = 0, agreed = 0;
                for (let i = 0; i < Math.min(rare.data.length, main.data.length); i++) {
                    if (rare.present && rare.present.length && !rare.present[i]) continue;
                    judged++;
                    if ((rare.data[i] & 0x7F) === (main.data[i] & 0x7F)) agreed++;
                }
                if (judged >= IDENTITY_MIN_JUDGED && agreed >= judged * MISREAD_VERSION_LATE_AGREEMENT) { dropped.add(rare); continue; }
                // Far rarer still, its packets may sit in other places than the page's (KWTV 1983-10-28 P012 "v14": three
                // copies against 170 of v2, eleven packets lost and the rest set sixteen late): then most of its blocks
                // of a packet's length are found in that version, moved by whole packets
                if (main.seen >= MISREAD_VERSION_FAR_RATIO * (rare.seen || 1) &&
                    blocksFoundMoved(rare, main) >= MISREAD_VERSION_FAR_BLOCKS) dropped.add(rare);
            }
        }
        return dropped.size ? records.filter((record) => !dropped.has(record)) : records;
    };

    /**
     * A second edition that is only copies of the first, received worse: its bytes are the first edition's, in place
     * or moved by whole packets (WBBM 1990-04-28 P056 "e2": nine copies whose first eight packets were lost and the
     * rest placed eight packets late; WCCO 1989-05-06 P4701 "e2": two copies that lost the last packet). Contents are
     * told apart while copies come in, half lost; by the end the vote shows which edition is the page itself.
     */
    const EDITION_COPY_AGREEMENT = 0.9, EDITION_COPY_RATIO = 2, EDITION_COPY_MAX_PACKETS = 16,
        EDITION_COPY_FEW_SEEN = 2, EDITION_COPY_FEW_RATIO = 3, EDITION_COPY_FEW_AGREEMENT = 0.78;
    const dropCopiesOfEditions = (records) => {
        const byPage = new Map();
        for (const record of records) {
            if (!record.data || !record.data.length || record.message || record.identity_lost || !isPresentation(record.type)) continue;
            const key = `${record.channel},${record.address},${record.version}`;
            if (!byPage.has(key)) byPage.set(key, []);
            byPage.get(key).push(record);
        }
        const usable = (record, i) => !(record.present && record.present.length) || !!record.present[i];
        const agreementAt = (rare, main, slip) => {
            let judged = 0, agreed = 0;
            for (let i = 0; i < rare.data.length; i++) {
                const j = i + slip;
                if (j < 0 || j >= main.data.length || !usable(rare, i) || !usable(main, j)) continue;
                judged++;
                if ((rare.data[i] & 0x7F) === (main.data[j] & 0x7F)) agreed++;
            }
            return [judged, agreed];
        };
        const dropped = new Set(), renumber = [];
        for (const list of byPage.values()) {
            if (list.length < 2) continue;
            const main = list.reduce((a, b) => ((b.seen || 0) > (a.seen || 0) ||
                ((b.seen || 0) === (a.seen || 0) && (b.intact_n || 0) > (a.intact_n || 0)) ? b : a));
            let any = false;
            for (const rare of list) {
                if (rare === main || (rare.seen || 0) * EDITION_COPY_RATIO > (main.seen || 0) ||
                    (rare.intact_n || 0) > (main.intact_n || 0)) continue;
                let held = 0;
                for (let i = 0; i < rare.data.length; i++) if (usable(rare, i)) held++;
                const slips = [0];
                for (let k = 1; k <= EDITION_COPY_MAX_PACKETS; k++) slips.push(27 * k, -27 * k, 28 * k, -28 * k);
                for (const slip of slips) {
                    const [judged, agreed] = agreementAt(rare, main, slip);
                    // a few copies, none whole, half lost (NAT_6615596 P053 v5 "e2": two copies, 675 bytes never received)
                    const bar = (rare.seen || 0) <= EDITION_COPY_FEW_SEEN && !rare.intact_n &&
                        (main.seen || 0) >= EDITION_COPY_FEW_RATIO * (rare.seen || 1) ? EDITION_COPY_FEW_AGREEMENT : EDITION_COPY_AGREEMENT;
                    if (judged >= Math.max(IDENTITY_MIN_JUDGED, held / 2) && agreed >= judged * bar) {
                        dropped.add(rare); any = true;
                        break;
                    }
                }
            }
            if (any) renumber.push(list);
        }
        if (!dropped.size) return records;
        for (const list of renumber) {
            const left = list.filter((record) => !dropped.has(record)).sort((a, b) => (a.edition || 1) - (b.edition || 1));
            left.forEach((record, k) => { record.edition = k + 1; record.editions = left.length; });
        }
        return records.filter((record) => !dropped.has(record));
    };

    const settleByWellReceivedTwin = (records, entryOf) => {
        const seven = (bytes) => Array.from(bytes, (byte) => byte & 0x7F);
        const candidates = records.filter((record) => record.data && record.data.length && isPresentation(record.type) && !record.identity_lost);
        const textOf = new Map();
        const foundIn = (twin, block) => {
            if (!textOf.has(twin)) textOf.set(twin, [seven(twin.data), String.fromCharCode(...seven(twin.data))]);
            const [bytes, text] = textOf.get(twin);
            const offsets = new Set();
            for (let j = 0; j + 6 <= block.length; j += 3) {
                const probe = block.slice(j, j + 6);
                if (probe.some((value) => value < 0)) continue;
                const key = String.fromCharCode(...probe);
                for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + 1)) offsets.add(at - j);
            }
            for (const offset of offsets) {
                if (offset < 0) continue;
                let judged = 0, agreed = 0;
                for (let i = 0; i < block.length; i++) {
                    if (block[i] < 0) continue;
                    judged++;
                    if (offset + i < bytes.length && bytes[offset + i] === block[i]) agreed++;
                }
                if (agreed >= TWIN_BLOCK_AGREEMENT * judged) return true;
            }
            return false;
        };
        for (const record of candidates) {
            if (record.seen > TWIN_MAX_SEEN || record.kept_intact) continue;
            const entry = entryOf.get(record);
            if (!entry || !entry.copies || !entry.copies.length || entry.intact_n > 0) continue;
            // Each copy's blocks: those its suffix check vouched for, and all it holds most of
            const copies = entry.copies.map(([bytes, present]) => {
                const vouched = [], held = [];
                for (let k = 0; k + TWIN_BLOCK <= bytes.length; k += TWIN_BLOCK) {
                    const block = [], sureBlock = [];
                    let sure = 0, got = 0;
                    for (let i = k; i < k + TWIN_BLOCK; i++) {
                        const level = present && i < present.length ? present[i] : 1;
                        block.push(level ? bytes[i] & 0x7F : -1);
                        sureBlock.push(level === 2 ? bytes[i] & 0x7F : -1);
                        if (level) got++;
                        if (level === 2) sure++;
                    }
                    if (sure >= TWIN_BLOCK * 0.6) vouched.push(sureBlock);
                    if (got >= TWIN_BLOCK * 0.6) held.push(block);
                }
                return [vouched, held];
            });
            if (copies.reduce((sum, [vouched]) => sum + vouched.length, 0) < TWIN_MIN_BLOCKS) continue;
            let twin = null;
            for (const other of candidates) {
                if (other === record || other.channel !== record.channel || other.version !== record.version ||
                    other.address === record.address || other.seen < TWIN_RATIO * record.seen ||
                    Math.abs(other.data.length - record.data.length) > 2 * TWIN_BLOCK) continue;
                const fits = copies.every(([vouched, held]) => {
                    if (!vouched.every((block) => foundIn(other, block))) return false;
                    let found = 0;
                    for (const block of held) if (foundIn(other, block)) found++;
                    return found >= TWIN_ALL_BLOCKS * held.length;
                });
                if (fits && (!twin || other.seen > twin.seen)) twin = other;
            }
            if (!twin) continue;
            record.data = [...twin.data];
        }

        // ... and a record received a few times, of another address or version, that reads as a record received eight
        // times as often or more but for a byte in fifty, none of them text (in either), each a single byte or a short
        // run, with nothing but padding at the end where one is longer: that record's page, its copies all misread the
        // same few bytes (WBBM 1984-12-20 page 100's News Update, seven copies, against page 001's 129: SET COLOR read as
        // APS throughout, the headline list shifted off the top and the world map striped)
        for (const record of candidates) {
            if (record.seen > NEAR_TWIN_MAX_SEEN || record.kept_intact) continue;
            const data = record.data;
            let twin = null;
            for (const other of candidates) {
                if (other === record || other.channel !== record.channel || other.seen < NEAR_TWIN_RATIO * record.seen) continue;
                if (other.address === record.address && other.version === record.version) continue;
                const theirs = other.data, shorter = Math.min(data.length, theirs.length);
                if (Math.abs(data.length - theirs.length) > NEAR_TWIN_TAIL) continue;
                const tailOf = data.length > shorter ? data : theirs;
                let padding = true;
                for (let i = shorter; i < tailOf.length; i++) if ((tailOf[i] & 0x7F) !== 0) padding = false;
                if (!padding) continue;
                let differing = 0, run = 0, ok = true;
                for (let i = 0; i < shorter && ok; i++) {
                    if (data[i] === theirs[i]) { run = 0; continue; }
                    differing++;
                    if (++run > NEAR_TWIN_RUN || differing > shorter * NEAR_TWIN_SHARE) ok = false;
                }
                if (!ok || !differing) continue;
                // (in text, only a letter read as another letter one bit away, and rarely: a digit or a word that
                // differs is another edition)
                const mine = readRoles(data), yours = readRoles(theirs);
                const letter = (value) => /[A-Za-z]/.test(String.fromCharCode(value & 0x7F));
                let misspelt = 0;
                for (let i = 0; i < shorter && ok; i++) {
                    if (data[i] === theirs[i] || (mine[i] !== ROLE_TEXT && yours[i] !== ROLE_TEXT)) continue;
                    const flipped = (data[i] ^ theirs[i]) & 0x7F;
                    if (!letter(data[i]) || !letter(theirs[i]) || (flipped & (flipped - 1)) !== 0) ok = false;
                    else if (++misspelt * NEAR_TWIN_TEXT_SPAN > shorter) ok = false;
                }
                if (ok && (!twin || other.seen > twin.seen)) twin = other;
            }
            if (!twin) continue;
            record.data = [...twin.data];
        }
    };

    const settleByCredibleCopies = (records, entryOf) => {
        for (const record of records) {
            if (!record.data || !isPresentation(record.type) || record.identity_lost) continue;
            const entry = entryOf.get(record);
            const rawCopies = entry && entry.copies && entry.copies.length >= CREDIBLE_MIN_COPIES ? entry.copies : null;
            if (!rawCopies) continue;
            const data = record.data;
            // Each copy lined up with the record as the vote lines it up (a copy that lost or gained bytes slips),
            // and used only where it agrees with the record on most of the bytes around
            const vote = [data, data.map(() => 1)];
            const lined = [];
            for (const copy of rawCopies) {
                let best = agreementWithVote(copy, vote, 0), bestSlip = 0;
                if (isOutlier(best)) {
                    for (let slip = -8; slip <= 8; slip++) {
                        if (!slip) continue;
                        const agreement = agreementWithVote(copy, vote, slip);
                        if (!isOutlier(agreement) && agreesBetter(agreement, best)) { best = agreement; bestSlip = slip; }
                    }
                    if (isOutlier(best)) continue;
                }
                lined.push(bestSlip ? shiftCopy(copy, bestSlip) : copy);
            }
            const received = (copy, at) => at < copy[0].length && !(copy[1] && at < copy[1].length && !copy[1][at]);
            const agreesAround = (copy, at) => {
                let compared = 0, agreed = 0;
                for (let k = at - CREDIBLE_WINDOW; k <= at + CREDIBLE_WINDOW; k++) {
                    if (k < 0 || k >= data.length || Math.abs(k - at) <= CREDIBLE_REACH || !received(copy, k)) continue;
                    compared++;
                    if (copy[0][k] === data[k]) agreed++;
                }
                return compared >= 8 && agreed >= CREDIBLE_LOCAL_AGREEMENT * compared;
            };
            const copies = lined;
            if (copies.length < CREDIBLE_MIN_COPIES) continue;
            // Only through a signal good on the whole (most copies agree with the record nearly throughout): through
            // a poor one (KCTV 1985, a byte in six misread) vouched copies misread too often for a few to judge by
            let compared = 0, agreed = 0;
            for (const copy of copies) for (let k = 0; k < data.length; k++) if (received(copy, k)) { compared++; if (copy[0][k] === data[k]) agreed++; }
            if (!compared || agreed < CREDIBLE_SIGNAL * compared) continue;
            // Drawing operands only: text has the vocabulary to settle it ("have" read "havU", "Campaign" "Cbmpbign")
            const roles = readRoles(data);
            let changed = null;
            for (let position = 0; position < data.length; position++) {
                let held = 0, total = 0;
                for (const copy of copies) {
                    if (!received(copy, position)) continue;
                    total++;
                    if (copy[0][position] === data[position]) held++;
                }
                if (total < CREDIBLE_MIN_COPIES || held < CREDIBLE_MIN_HOLDERS || held * 2 >= total) continue;
                const credible = copies.filter((copy) => received(copy, position) && copy[0][position] === data[position] && agreesAround(copy, position));
                for (let at = Math.max(0, position - CREDIBLE_REACH); at <= Math.min(data.length - 1, position + CREDIBLE_REACH); at++) {
                    if (at === position) continue;
                    const current = (changed || data)[at];
                    const tally = new Map();
                    for (const copy of credible) if (received(copy, at) && copy[1] && copy[1][at] === 2) tally.set(copy[0][at], (tally.get(copy[0][at]) || 0) + 1);
                    let best = null, bestCount = 0, others = 0;
                    for (const [value, count] of tally) if (count > bestCount) { best = value; bestCount = count; }
                    for (const [value, count] of tally) if (value !== best) others += count;
                    // (PDI operands only, both ways: a command taken from a few copies breaks more than it mends,
                    // CBS 1990-03-23's caption guide drawn as an empty panel)
                    if (best === null || best === current || !ODD_PARITY[best & 0xFF] || (best & 0x7F) < 0x40 || (current & 0x7F) < 0x40 || roles[at] !== ROLE_PDI) continue;
                    if (bestCount < CREDIBLE_MIN_HOLDERS || bestCount < CREDIBLE_DOMINANCE * others) continue;
                    if (!changed) changed = [...data];
                    changed[at] = best;
                }
            }
            if (changed) {
                let count = 0;
                for (let i = 0; i < data.length; i++) if (changed[i] !== data[i]) count++;
                record.data = changed;
                record.settled_by_credible_copies = count;
            }
        }
    };

    /**
     * JS-only: an APS (0x1C, active position set) takes two bytes of position, row and column. One that some of the
     * copies read as SET COLOR (0x3C: the two differ in bit 5 alone), or as 0x9C, a bit from both with parity failing,
     * and that is followed by some other number of
     * operand bytes, three (a color's) or one, was a SET COLOR; one followed by two, where a quarter of the copies read
     * it so. (WBBM 1984-12-20's News Update: through the recording
     * the bit dropped again and again, in copies whose checks passed too, and the vote read SET COLOR as APS four
     * times on the page; its colors never set, the white panel and its map were drawn in the border's blue stripes,
     * and the ARCO logo lost its lettering.)
     */
    const settleColorsReadAsPositions = (records, readingsOf) => {
        const APS = 0x1C, SET_COLOR = 0x3C, SHIFTS = new Set([0x0E, 0x0F, 0x1B, 0x19, 0x1D]);
        for (const [record, alternatives] of readingsOf) {
            if (!record.data || !isPresentation(record.type) || record.identity_lost) continue;
            const readingsAt = new Map(alternatives.map(([position, readings]) => [position, readings]));
            let data = null;
            for (let position = 0; position < record.data.length; position++) {
                const current = record.data[position];
                const code = current & 0x7F;
                if (code >= 0x20 || SHIFTS.has(code) || (code === APS && current !== APS)) continue;     // (APS: as read with parity right)
                let operands = 0;
                while (position + 1 + operands < record.data.length && (record.data[position + 1 + operands] & 0x7F) >= 0x40) operands++;
                const readings = readingsAt.get(position);
                if (!readings) continue;
                let color = 0, total = 0, held = 0;
                // (a copy that read it with parity failing, 0x9C, is a bit from either)
                for (const [value, weight] of readings) {
                    total += weight;
                    if (value === 0xBC || value === 0x9C) color += weight;
                    if ((value & 0x7F) === (current & 0x7F)) held += weight;
                }
                if (color < 255) continue;
                // Another control code than APS: only where it reads SET COLOR with operands after it, and most of the
                // copies read 0x9C or 0xBC, four times as many as hold the code (WBBM's Closed Caption Guide: SET COLOR
                // before the last rule, read 0x9C by 27 copies and RS by 5; RS won, the rule was drawn in black
                // across the title)
                if (current !== APS && (operands === 0 || color * 2 < total || color < 4 * held || color < 2 * 255)) continue;
                // Two operands fit an APS, and a SET COLOR of two bytes: there, two copies at least and a quarter of
                // them must have read it so (WBBM's CBS Records ad: SET COLOR "A@", read APS by 21 copies and SET
                // COLOR by 11; the rest of the screen was drawn in white)
                if (operands === 2 && (color < 2 * 255 || color * 4 < total)) continue;
                if (!data) data = [...record.data];
                data[position] = 0xBC;
                if (current === APS) continue;
                // Its operands as well, where most of the copies read one with only its parity bit lost (0x71 for
                // 0xF1), four times as many as hold the reading that won (the Closed Caption Guide's rule: 0x71 by 27
                // copies, 0x79 by 5; the same SET COLOR elsewhere on the page reads 0xF1)
                for (let at = position + 1; at <= position + operands; at++) {
                    const operandReadings = readingsAt.get(at);
                    if (!operandReadings) continue;
                    const weights = new Map();
                    for (const [value, weight] of operandReadings) weights.set(value, (weights.get(value) || 0) + weight);
                    const held = weights.get(data[at]) || 0;
                    for (const [value, weight] of weights) {
                        if (value & 0x80 || ODD_PARITY[value]) continue;
                        if (weight < 4 * held || weight < 2 * 255 || !ODD_PARITY[value | 0x80]) continue;
                        data[at] = value | 0x80;
                        break;
                    }
                }
            }
            if (data) record.data = data;
        }
    };

    /**
     * JS-only: a control code the copies split on, followed by the same run of bytes that follows another control code
     * twice or more elsewhere in the record, is taken to be that one, where the copies support it (read directly, or one
     * bit from readings that failed parity: a quarter of them at least). (WBBM 1984-12-20's News Update index: after
     * "Page", the APR that ends each headline's line, followed as the other five by SO, a relative POINT SET and SI, was
     * read CS with parity failing by 16 copies and APB by 2; APB won, and the first headline was drawn on "Page"'s line.)
     */
    const OWN_PATTERN_RUN = 7, OWN_PATTERN_MIN = 2, OWN_PATTERN_SUPPORT = 0.25;
    const settleControlsByOwnPattern = (records, readingsOf) => {
        const SHIFTS = new Set([0x0E, 0x0F, 0x1B, 0x19, 0x1D]);
        for (const [record, alternatives] of readingsOf) {
            if (!record.data || !isPresentation(record.type) || record.identity_lost) continue;
            const data = record.data, seven = (at) => data[at] & 0x7F;
            let changed = null;
            for (const [position, readings] of alternatives) {
                if (position + OWN_PATTERN_RUN >= data.length || seven(position) >= 0x20) continue;
                let total = 0, held = 0;
                for (const [value, weight] of readings) { total += weight; if (value === data[position]) held = weight; }
                if (held * 2 >= total) continue;
                const after = (at) => { for (let k = 1; k <= OWN_PATTERN_RUN; k++) if (seven(at + k) !== seven(position + k)) return false; return true; };
                const found = new Map();
                for (let at = 0; at + OWN_PATTERN_RUN < data.length; at++) {
                    if (at === position || seven(at) >= 0x20 || !after(at)) continue;
                    found.set(data[at], (found.get(data[at]) || 0) + 1);
                }
                if (found.size !== 1) continue;
                const [[value, count]] = [...found];
                if (count < OWN_PATTERN_MIN || value === data[position]) continue;
                // never trade a code-set shift (SO, SI, ESC, SS2, SS3) for anything else, or back
                if (SHIFTS.has(seven(position)) || SHIFTS.has(value & 0x7F)) continue;
                let support = 0;
                for (const [reading, weight] of readings) {
                    if (reading === value) support += weight;
                    else if (!ODD_PARITY[reading & 0xFF] && countSetBits((reading ^ value) & 0xFF) === 1) support += weight;
                }
                if (support < OWN_PATTERN_SUPPORT * total) continue;
                if (!changed) changed = [...data];
                changed[position] = value;
            }
            if (changed) record.data = changed;
        }
    };

    const settleWordsByVocabulary = (records, readingsOf) => {
        if (!readingsOf.size) return;
        const vocabulary = new Map(), pending = [];
        for (const record of records) {
            if (!record.data || !record.data.length || !isPresentation(record.type)) continue;
            const roles = readRoles(record.data), readings = new Map(readingsOf.get(record) || []);
            for (const [from, to] of wordsOf(record.data, roles)) {
                const contested = [];
                for (let i = from; i < to; i++) if (readings.has(i)) contested.push(i);
                if (!contested.length) {
                    const word = spell(record.data, from, to);
                    vocabulary.set(word, (vocabulary.get(word) || 0) + 1);
                } else if (contested.length <= WORD_MAX_CONTESTED) pending.push([record, from, to, contested, readings]);
            }
        }
        // Letter pairs the vocabulary uses: a voted spelling with a pair no agreed word has ("Uovjet": "uo", "vj")
        // is not a word, and is put right when a reading the vocabulary has twice or more is among the copies'. A
        // spelling with no such pair may be a real word ("Fare", "Wild") and is let stand
        const pairs = new Set();
        for (const word of vocabulary.keys()) for (let i = 0; i + 1 < word.length; i++) pairs.add(word.slice(i, i + 2));
        const oddPair = (word) => { for (let i = 0; i + 1 < word.length; i++) if (!pairs.has(word.slice(i, i + 2))) return true; return false; };
        for (const [record, from, to, contested, readings] of pending) {
            const votedWord = spell(record.data, from, to);
            if (vocabulary.has(votedWord)) continue;
            if (!oddPair(votedWord)) continue;
            const minimumCount = 2;
            // Every combination of the letters the copies read at the contested positions
            let combinations = [[]];
            for (const position of contested) {
                // A letter of the same case, held by at least a third as many copies as the vote's: a reading the copies
                // all but ruled out, or one that changes a capital, is not one to choose by spelling
                const voted = record.data[position], votedWeight = readings.get(position).find(([value]) => value === voted)?.[1] || 0;
                const upper = (byte) => (byte & 0x7F) < 0x60;
                const letters = readings.get(position).filter(([value, weight]) => isLetter(value) &&
                    upper(value) === upper(voted) && weight * 3 >= votedWeight).map(([value]) => value);
                if (!letters.includes(voted)) letters.push(voted);
                combinations = combinations.flatMap((partial) => letters.map((letter) => [...partial, letter]));
                if (combinations.length > WORD_MAX_READINGS) break;
            }
            if (combinations.length > WORD_MAX_READINGS) continue;
            let best = null, bestCount = 0, tie = false;
            for (const letters of combinations) {
                const trial = record.data.slice(from, to);
                contested.forEach((position, k) => { trial[position - from] = letters[k]; });
                const count = vocabulary.get(spell(trial, 0, trial.length)) || 0;
                if (count > bestCount) { best = letters; bestCount = count; tie = false; } else if (count && count === bestCount) tie = true;
            }
            if (!best || tie || bestCount < minimumCount) continue;
            const data = record.data.slice();
            contested.forEach((position, k) => { data[position] = best[k]; });
            record.data = data;
        }
    };

    /**
     * JS-only: letters a recording misreads the same way in every copy (WSBT 1984 reads "the" as "t(j", "t(e" or
     * "thj" a third of the time: h as "(", e as "j") are learned from the recording itself and put back. A spelling
     * seen far less often than one a letter or two away from it ("thj" 13 times, "the" 170) teaches that swap; swaps
     * taught 20 or more times are applied to spellings no more than a fifth as common as what they become.
     */
    const SYSTEMATIC_MIN_LESSONS = 20, SYSTEMATIC_STRONG_LESSONS = 50, SYSTEMATIC_RATIO = 5, SYSTEMATIC_MIN_WORD = 3;
    const isWordByte = (byte) => isLetter(byte) || (byte & 0x7F) === 0x28;
    // JS-only: a SELECT COLOR (0x3E) read as the operand byte 0x5E (bits 5 and 6 both flipped, which keeps the parity) in
    // a run of colour-map entries, each SELECT COLOR n then SET COLOR or BLINK (CBS 1987-11-30: the News Update and index
    // pages define their colour map so, and that tape reads 0x3E as 0x5E so often that every copy of some entries has
    // it: the entry was never selected, its colours went to the one before, and the pages came out pink and orange).
    // A 0x5E read as drawing code, followed by an operand and then the SET COLOR or BLINK its neighbours one entry
    // away (6 or 7 bytes) begin with SELECT COLOR before, is put back.
    const repairColorSelects = (data) => {
        let result = data, roles = null;
        for (let i = 0; i + 2 < data.length; i++) {
            if ((data[i] & 0x7F) !== 0x5E) continue;
            const next = data[i + 2] & 0x7F;
            if (next !== 0x3C && next !== 0x3F) continue;
            const operand = data[i + 1] & 0x7F;
            if (operand < 0x40) continue;
            const neighbour = [i - 7, i - 6, i + 6, i + 7].some((j) => j >= 0 && j + 2 < data.length &&
                (data[j] & 0x7F) === 0x3E && (data[j + 2] & 0x7F) === next && (data[j + 1] & 0x7F) >= 0x40);
            if (!neighbour) continue;
            if (!roles) roles = readRoles(data);
            if (roles[i] === ROLE_TEXT) continue;
            if (result === data) result = [...data];
            result[i] = (data[i] & 0x80) | 0x3E;
        }
        return result;
    };

    const settleSystematicMisreads = (records) => {
        const spans = [], counts = new Map();
        for (const record of records) {
            if (!record.data || !record.data.length || !isPresentation(record.type)) continue;
            const roles = readRoles(record.data);
            let start = -1;
            for (let i = 0; i <= record.data.length; i++) {
                const inWord = i < record.data.length && roles[i] === ROLE_TEXT && isWordByte(record.data[i]);
                if (inWord && start < 0) start = i;
                if (!inWord && start >= 0) {
                    if (i - start >= SYSTEMATIC_MIN_WORD) {
                        const word = spell(record.data, start, i);
                        spans.push([record, start, i, word]);
                        counts.set(word, (counts.get(word) || 0) + 1);
                    }
                    start = -1;
                }
            }
        }
        // Group spellings by length, to find the common word a letter or two from a rare one
        const byLength = new Map();
        for (const [word, count] of counts) {
            if (!byLength.has(word.length)) byLength.set(word.length, []);
            byLength.get(word.length).push([word, count]);
        }
        for (const list of byLength.values()) list.sort((a, b) => b[1] - a[1]);
        const nearestCommon = (word, count) => {
            for (const [other, otherCount] of byLength.get(word.length) || []) {
                if (otherCount < count * SYSTEMATIC_RATIO) break;
                if (other.includes('(')) continue;
                let differences = 0;
                for (let i = 0; i < word.length && differences < 3; i++) if (word[i] !== other[i]) differences++;
                if (differences && differences <= 2) return other;
            }
            return null;
        };
        // Only a spelling that can't be a word is taken for a misreading: one with a "(" in it, or a letter pair no
        // spelling seen three times or more has ("thj": "hj"); "are" next to "the" teaches nothing
        const pairs = new Set();
        for (const [word, count] of counts) {
            if (count < 3 || word.includes('(')) continue;
            for (let i = 0; i + 1 < word.length; i++) pairs.add(word.slice(i, i + 2));
        }
        const misread = (word) => {
            if (word.includes('(')) return true;
            for (let i = 0; i + 1 < word.length; i++) if (!pairs.has(word.slice(i, i + 2))) return true;
            return false;
        };
        const lessons = new Map();
        for (const [word, count] of counts) {
            if (!misread(word)) continue;
            const other = nearestCommon(word, count);
            if (!other) continue;
            for (let i = 0; i < word.length; i++) if (word[i] !== other[i]) {
                const key = word[i] + other[i];
                lessons.set(key, (lessons.get(key) || 0) + count);
            }
        }
        const swaps = new Set([...lessons].filter(([, n]) => n >= SYSTEMATIC_MIN_LESSONS).map(([key]) => key));
        if (!swaps.size) return;
        // A spelling with nothing odd about it is put right too where a single letter, swapped as the recording
        // swaps it most often (50 times or more), makes it a far commoner word: "thj" (common enough to have its
        // letter pairs counted) becomes "the"
        const strongSwaps = new Set([...lessons].filter(([, n]) => n >= SYSTEMATIC_STRONG_LESSONS).map(([key]) => key));
        const oneStrongSwap = (word, other) => {
            let differences = 0, strong = true;
            for (let i = 0; i < word.length; i++) if (word[i] !== other[i]) { differences++; if (!strongSwaps.has(word[i] + other[i])) strong = false; }
            return differences === 1 && strong;
        };
        for (const [record, from, to, word] of spans) {
            if (!misread(word)) {
                const other = nearestCommon(word, counts.get(word));
                if (!other || !oneStrongSwap(word, other)) continue;
            }
            // Words in capitals (names, call letters, headings) are left: their letter pairs are no guide
            const original = spell(record.data, from, to).length && String.fromCharCode(...record.data.slice(from, to).map((byte) => byte & 0x7F));
            if (original.slice(1) === original.slice(1).toUpperCase() && /[A-Z]/.test(original.slice(1))) continue;
            const other = nearestCommon(word, counts.get(word));
            if (!other) continue;
            let allowed = true;
            for (let i = 0; i < word.length; i++) if (word[i] !== other[i] && !swaps.has(word[i] + other[i])) { allowed = false; break; }
            if (!allowed) continue;
            const data = record.data.slice();
            for (let i = 0; i < word.length; i++) {
                if (word[i] === other[i]) continue;
                // Keep the letter's case: the vocabulary is spelled in lower case
                const original = data[from + i] & 0x7F, upper = original >= 0x41 && original <= 0x5A;
                const code = upper ? other.toUpperCase().charCodeAt(i) : other.charCodeAt(i);
                data[from + i] = withOddParity(code);
            }
            record.data = data;
        }
    };

    // ---------------------------------------------------------------------------
    // Contents (decode-orc PR #328): one identity (channel, address, version) can carry more than one page over a
    // recording — a carousel's versions come round again with new pages, a page is replaced without its version
    // moving. A copy that agrees with none of the contents held under its identity starts one of its own.
    // ---------------------------------------------------------------------------
    const SAME_CONTENT_PERCENT = 50, MAX_RECORD_SLIP = 8, OUTLIER_MIN_JUDGED = 16;
    const CONTENT_WINDOW_BYTES = 54, CONTENT_WINDOW_SLIP = 32, CONTENT_WINDOW_MIN_JUDGED = 8, CONTENT_WINDOW_PERCENT = 70;
    const JOIN_WINDOW_SLIP = 81;
    const NOVEL_RUN = 12, NOVEL_MIN_SEEN = 2, NOVEL_MIN_TEXT = 96, NOVEL_TEXT_PERCENT = 85;
    const PAGE_DIFFERENCE_BYTES = 32, PAGE_DIFFERENCE_RUN = 4, PAGE_DIFFERENCE_QUIET_REACH = 14, PAGE_DIFFERENCE_QUIET_FAILURES = 2;
    const PAGE_DIFFERENCE_VOUCHED_BYTES = 6, PAGE_DIFFERENCE_VOUCHED_PERCENT = 8, DISPLACEMENT_CONTEXT = 3, DISPLACEMENT_REACH = 96;
    const SPLICE_MAX_SEEN = 2, SPLICE_MIN_BYTES = 64, SPLICE_PROBE = 24, SPLICE_WINDOW = 28;
    const IDENTITY_MIN_JUDGED = 48, MISREAD_VERSION_RATIO = 20, MISREAD_VERSION_MIN_MAIN = 20, MISREAD_VERSION_AGREEMENT = 0.9;
    const MISADDRESSED_SEEN_RATIO = 4, SAME_IDENTITY_CONTENT = 0.5;
    const OVERRULE_MIN_COPIES = 3, OVERRULE_SHARE = 0.9, OVERRULE_STRONG_COPIES = 8, OVERRULE_STRONG_FACTOR = 5;
    const MISNAMED_MAX_SEEN = 2, MISNAMED_SEEN_RATIO = 10, MISNAMED_AGREEMENT = 0.9;

    /** A copy's bytes as the content comparisons read them: each byte where it arrived passing parity, else -1. */
    const readingCache = new WeakMap();
    const byteReading = (copy) => {
        let reading = readingCache.get(copy);
        if (reading) return reading;
        const [data, present] = copy, n = data.length;
        const usable = new Int16Array(n), arrived = new Uint8Array(n), vouched = new Uint8Array(n);
        for (let i = 0; i < n; i++) {
            const came = i >= present.length || present[i] !== 0;
            arrived[i] = came ? 1 : 0;
            usable[i] = came && ODD_PARITY[data[i] & 0xFF] ? data[i] : -1;
            vouched[i] = usable[i] >= 0 && i < present.length && present[i] === 2 ? 1 : 0;
        }
        reading = { n, usable, arrived, vouched, index: null };
        readingCache.set(copy, reading);
        return reading;
    };
    /** Where each usable byte value stands in a reading, and a running count of usable bytes (for the fast paths). */
    const readingIndex = (reading) => {
        if (reading.index) return reading.index;
        const { n, usable } = reading, start = new Int32Array(257), prefix = new Int32Array(n + 1);
        for (let i = 0; i < n; i++) {
            prefix[i + 1] = prefix[i] + (usable[i] >= 0 ? 1 : 0);
            if (usable[i] >= 0) start[usable[i] + 1]++;
        }
        for (let v = 0; v < 256; v++) start[v + 1] += start[v];
        const fill = start.slice(0, 256), positions = new Int32Array(prefix[n]);
        for (let i = 0; i < n; i++) if (usable[i] >= 0) positions[fill[usable[i]]++] = i;
        reading.index = { start, positions, prefix };
        return reading.index;
    };
    /** First index in positions[lo, hi) holding a value ≥ target. */
    const lowerBound = (positions, lo, hi, target) => {
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (positions[mid] < target) lo = mid + 1; else hi = mid;
        }
        return lo;
    };
    let slipCounts = new Int32Array(0);
    const usableAt = (reading, position) => (position >= 0 && position < reading.n ? reading.usable[position] : -1);
    const failingAt = (reading, position) => position >= 0 && position < reading.n && reading.arrived[position] === 1 && reading.usable[position] < 0;

    /** [judged, agreed]: `copy`'s byte p + slip read as `held`'s byte p, over the bytes both hold passing parity. */
    const contentAgreementAt = (held, copy, slip, from = 0, to = Infinity) => {
        let judged = 0, agreed = 0;
        const end = Math.min(to, held.n), first = Math.max(from, -slip), last = Math.min(end, copy.n - slip);
        for (let p = first; p < last; p++) {
            const a = held.usable[p];
            if (a < 0) continue;
            const b = copy.usable[p + slip];
            if (b < 0) continue;
            judged++;
            if (a === b) agreed++;
        }
        return [judged, agreed];
    };

    /**
     * contentAgreementAt for every slip in [-maxSlip, maxSlip] at once over the whole of `held`: [judged[], agreed[]],
     * indexed by slip + maxSlip. Counted from where each byte value stands in the copy (same counts, fewer steps).
     */
    const allSlipAgreements = (held, copy, maxSlip) => {
        const span = 2 * maxSlip + 1, judged = new Int32Array(span), agreed = new Int32Array(span);
        const { start, positions, prefix } = readingIndex(copy), heldBytes = held.usable, copyBytes = copy.usable;
        const unusable = [];
        for (let p = 0; p < held.n; p++) {
            const value = heldBytes[p];
            if (value < 0) { unusable.push(p); continue; }
            const end = start[value + 1];
            for (let i = lowerBound(positions, start[value], end, p - maxSlip); i < end; i++) {
                const slip = positions[i] - p;
                if (slip > maxSlip) break;
                agreed[slip + maxSlip]++;
            }
        }
        for (let slip = -maxSlip; slip <= maxSlip; slip++) {
            const first = Math.max(0, -slip), last = Math.min(held.n, copy.n - slip);
            if (last <= first) continue;
            let count = prefix[last + slip] - prefix[first + slip];
            for (const p of unusable) if (p >= first && p < last && copyBytes[p + slip] >= 0) count--;
            judged[slip + maxSlip] = count;
        }
        return [judged, agreed];
    };

    /**
     * Whether copy's byte q, read as held's byte p, moved rather than changed: the copy's bytes around it
     * (3 either side, at least 4 usable) agree four in five with held's at some other offset within 96.
     * Only an offset where at least four context bytes match can pass, so the offsets are found from where the
     * context bytes stand in held rather than by trying all 192 (same answer, decode-orc does the latter).
     */
    const offsetHits = new Int32Array(2 * DISPLACEMENT_REACH + 1), offsetsTouched = [];
    const displaced = (held, p, copy, q) => {
        const width = 2 * DISPLACEMENT_CONTEXT + 1, context = new Array(width);
        let usableContext = 0;
        for (let k = 0; k < width; k++) {
            context[k] = usableAt(copy, q + k - DISPLACEMENT_CONTEXT);
            if (context[k] >= 0) usableContext++;
        }
        if (usableContext < 4) return false;
        const { start, positions } = readingIndex(held);
        offsetsTouched.length = 0;
        for (let k = 0; k < width; k++) {
            const value = context[k];
            if (value < 0) continue;
            const base = p + k - DISPLACEMENT_CONTEXT;
            const end = start[value + 1];
            for (let i = lowerBound(positions, start[value], end, base - DISPLACEMENT_REACH); i < end; i++) {
                const offset = positions[i] - base;
                if (offset > DISPLACEMENT_REACH) break;
                if (offset === 0) continue;
                if (offsetHits[offset + DISPLACEMENT_REACH]++ === 0) offsetsTouched.push(offset);
            }
        }
        let found = false;
        for (const offset of offsetsTouched) {
            const agreed = offsetHits[offset + DISPLACEMENT_REACH];
            offsetHits[offset + DISPLACEMENT_REACH] = 0;
            if (found || agreed < 4) continue;
            let judged = 0;
            for (let k = 0; k < width; k++) {
                if (context[k] >= 0 && usableAt(held, p + k - DISPLACEMENT_CONTEXT + offset) >= 0) judged++;
            }
            if (judged >= 4 && agreed * 5 >= judged * 4) found = true;
        }
        return found;
    };

    /** Whether `copy` (its byte p + slip read as held's p) carries something `held` does not: another page's bytes. */
    const carriesMoreThan = (held, copy, slip) => {
        const n = held.n;
        const differs = (p) => {
            const a = held.usable[p], b = usableAt(copy, p + slip);
            return a >= 0 && b >= 0 && a !== b;
        };
        let vouchedJudged = 0;
        const vouchedDiffering = [];
        for (let p = 0; p < n; p++) {
            const q = p + slip;
            if (!held.vouched[p] || q < 0 || q >= copy.n || !copy.vouched[q]) continue;
            vouchedJudged++;
            if (held.usable[p] !== copy.usable[q]) vouchedDiffering.push(p);
        }
        const vouchedEnough = (count) => count >= PAGE_DIFFERENCE_VOUCHED_BYTES && count * 100 >= vouchedJudged * PAGE_DIFFERENCE_VOUCHED_PERCENT;
        if (vouchedEnough(vouchedDiffering.length)) {
            let foreign = 0;
            for (const p of vouchedDiffering) {
                if (!displaced(held, p, copy, p + slip)) foreign++;
                if (vouchedEnough(foreign)) return true;          // the count only grows: the answer is settled
            }
        }
        const quiet = (from, to) => {
            let failing = 0;
            for (let p = from - PAGE_DIFFERENCE_QUIET_REACH; p < to + PAGE_DIFFERENCE_QUIET_REACH; p++) {
                if (failingAt(held, p)) failing++;
                if (failingAt(copy, p + slip)) failing++;
            }
            return failing <= PAGE_DIFFERENCE_QUIET_FAILURES;
        };
        let foreign = 0;
        for (let p = 0; p < n && foreign < PAGE_DIFFERENCE_BYTES;) {
            if (!differs(p)) { p++; continue; }
            let end = p;
            while (end < n && differs(end)) end++;
            if (end - p >= PAGE_DIFFERENCE_RUN && quiet(p, end)) {
                let run = 0;
                for (let k = p; k <= end; k++) {
                    if (k < end && !displaced(held, k, copy, k + slip)) {
                        run++;
                        if (run >= PAGE_DIFFERENCE_RUN && foreign + run >= PAGE_DIFFERENCE_BYTES) return true;   // settled
                        continue;
                    }
                    if (run >= PAGE_DIFFERENCE_RUN) foreign += run;
                    run = 0;
                }
            }
            p = end;
        }
        return foreign >= PAGE_DIFFERENCE_BYTES;
    };

    /** Two pages built on one layout rather than copies of one page: each carries something the other does not. */
    const differentPages = (a, b, slip) => carriesMoreThan(a, b, slip) && carriesMoreThan(b, a, -slip);

    /**
     * Agreement window by window, each window at its own best slip within maxSlip. Counted from where each byte
     * value stands in the copy and a running count of its usable bytes rather than slip by slip (same counts).
     */
    const windowedAgreement = (held, copy, maxSlip, needPercent = 0) => {
        let judged = 0, agreed = 0;
        const heldBytes = held.usable, copyBytes = copy.usable, span = 2 * maxSlip + 1;
        const { start, positions, prefix } = readingIndex(copy), heldPrefix = readingIndex(held).prefix;
        if (slipCounts.length < span) slipCounts = new Int32Array(span);
        for (let from = 0; from < held.n; from += CONTENT_WINDOW_BYTES) {
            // Even if every usable byte left were judged and agreed, the share could not reach what is needed:
            // the answer (fails) is settled, so stop counting
            if (needPercent > 0) {
                const left = heldPrefix[held.n] - heldPrefix[from];
                if ((agreed + left) * 100 < (judged + left) * needPercent) return [judged, agreed];
            }
            const to = Math.min(from + CONTENT_WINDOW_BYTES, held.n);
            let usableHere = 0;
            const unusable = [];
            for (let p = from; p < to; p++) if (heldBytes[p] >= 0) usableHere++; else unusable.push(p);
            if (usableHere < CONTENT_WINDOW_MIN_JUDGED) continue;      // no slip can judge enough here
            slipCounts.fill(0, 0, span);
            for (let p = from; p < to; p++) {
                const value = heldBytes[p];
                if (value < 0) continue;
                const end = start[value + 1];
                for (let i = lowerBound(positions, start[value], end, p - maxSlip); i < end; i++) {
                    const slip = positions[i] - p;
                    if (slip > maxSlip) break;
                    slipCounts[slip + maxSlip]++;
                }
            }
            let bestJudged = -1, bestAgreed = 0;
            for (let slip = -maxSlip; slip <= maxSlip; slip++) {
                const first = Math.max(from, -slip), last = Math.min(to, copy.n - slip);
                if (last <= first) continue;
                // usable pairs: the copy's usable bytes over the range, less those facing a held byte that is not
                let windowJudged = prefix[last + slip] - prefix[first + slip];
                for (const p of unusable) if (p >= first && p < last && copyBytes[p + slip] >= 0) windowJudged--;
                const windowAgreed = slipCounts[slip + maxSlip];
                if (windowJudged >= CONTENT_WINDOW_MIN_JUDGED && (bestJudged < 0 ||
                    windowAgreed * Math.max(1, bestJudged) > bestAgreed * Math.max(1, windowJudged))) {
                    bestJudged = windowJudged; bestAgreed = windowAgreed;
                }
            }
            if (bestJudged >= 0) { judged += bestJudged; agreed += bestAgreed; }
        }
        return [judged, agreed];
    };

    /** Whether `copy` agrees with `held` as a copy of its content does; returns {agreement, slip} or null. */
    const agreesAsOneContent = (held, heldIntact, copy, copyIntact, windowSlip) => {
        const longer = Math.max(held.n, copy.n), shorter = Math.min(held.n, copy.n);
        if (heldIntact && copyIntact && longer - shorter > MAX_RECORD_SLIP) return null;
        const same = ([judged, agreed]) => judged < OUTLIER_MIN_JUDGED || agreed * 100 >= judged * SAME_CONTENT_PERCENT;
        let agreement = contentAgreementAt(held, copy, 0), slip = 0;
        if (same(agreement)) return { agreement, slip };
        const [judgedAt, agreedAt] = allSlipAgreements(held, copy, MAX_RECORD_SLIP);
        for (let candidateSlip = -MAX_RECORD_SLIP; candidateSlip <= MAX_RECORD_SLIP; candidateSlip++) {
            if (candidateSlip === 0) continue;
            const candidate = [judgedAt[candidateSlip + MAX_RECORD_SLIP], agreedAt[candidateSlip + MAX_RECORD_SLIP]];
            if (agreesBetter(candidate, agreement)) { agreement = candidate; slip = candidateSlip; }
        }
        if (same(agreement)) return { agreement, slip };
        const lineUp = ([judged, agreed]) => judged >= OUTLIER_MIN_JUDGED && agreed * 100 >= judged * CONTENT_WINDOW_PERCENT;
        const overHeld = windowedAgreement(held, copy, windowSlip, CONTENT_WINDOW_PERCENT);
        if (lineUp(overHeld)) return { agreement: overHeld, slip };
        const overCopy = windowedAgreement(copy, held, windowSlip, CONTENT_WINDOW_PERCENT);
        if (lineUp(overCopy)) return { agreement: overCopy, slip };
        return null;
    };

    /**
     * Whether `copy` carries the content `held` does: its agreement, or null when it does not. With `why`, a copy
     * that agrees but carries another page on the same layout is reported as why.otherPage = true.
     */
    const sameContent = (heldCopy, heldIntact, copyOf, copyIntact, windowSlip = CONTENT_WINDOW_SLIP, why = null) => {
        const held = byteReading(heldCopy), copy = byteReading(copyOf);
        const found = agreesAsOneContent(held, heldIntact, copy, copyIntact, windowSlip);
        if (!found) return null;
        if (differentPages(held, copy, found.slip)) { if (why) why.otherPage = true; return null; }
        return found.agreement;
    };

    /** The best agreement of `b` with `a` (slip within ±8): [judged, agreed, slip]. */
    const bestSlipAgreement = (a, b) => {
        const [judgedAt, agreedAt] = allSlipAgreements(a, b, MAX_RECORD_SLIP);
        let best = [judgedAt[MAX_RECORD_SLIP], agreedAt[MAX_RECORD_SLIP]], bestSlip = 0;
        for (let slip = -MAX_RECORD_SLIP; slip <= MAX_RECORD_SLIP; slip++) {
            const candidate = [judgedAt[slip + MAX_RECORD_SLIP], agreedAt[slip + MAX_RECORD_SLIP]];
            if (agreesBetter(candidate, best)) { best = candidate; bestSlip = slip; }
        }
        return [best[0], best[1], bestSlip];
    };

    /** Share of parity-passing bytes two votes agree on (0 below 48 judged, or where they are two pages on one layout). */
    const voteAgreement = (aCopy, bCopy) => {
        const a = byteReading(aCopy), b = byteReading(bCopy);
        const [judged, agreed, slip] = bestSlipAgreement(b, a);
        if (judged < IDENTITY_MIN_JUDGED) return 0;
        const share = agreed / judged;
        if (share >= SAME_IDENTITY_CONTENT && differentPages(b, a, slip)) return 0;
        return share;
    };
    const viewsDifferAsPages = (aCopy, bCopy) => {
        const a = byteReading(aCopy), b = byteReading(bCopy);
        return differentPages(a, b, bestSlipAgreement(a, b)[2]);
    };
    const copiesAgree = (aCopy, bCopy) => {
        const [judged, agreed] = bestSlipAgreement(byteReading(aCopy), byteReading(bCopy));
        return judged >= IDENTITY_MIN_JUDGED && agreed * 2 >= judged;
    };
    const usableCount = (copy) => {
        const reading = byteReading(copy);
        let count = 0;
        for (let i = 0; i < reading.n; i++) if (reading.usable[i] >= 0) count++;
        return count;
    };

    const FLAG_TALLY = [...FLAGS_VOTED];

    const LONG_SERIES_BYTES = 16384;
    class Catalog {
        constructor() {
            this.entries = new Map();          // `${channel},${address},${version},${content}` → entry
            this.identities = new Map();       // `${channel},${address},${version}` → [content numbers]
        }

        static identityKey(message) { return `${message.channel},${message.address},${message.version}`; }

        /** True unless a record's bytes fail odd parity too often to be final (fewer than 90% odd = not parity data at all). */
        static parityClean(data) {
            let odd = 0;
            for (const byte of data) odd += ODD_PARITY[byte & 0xFF];
            return data.length === 0 || odd === data.length || odd * 10 < data.length * 9;
        }

        /** 2 = complete, intact and parity-clean (final); 1 = complete and intact but with bad bytes; 0 = damaged. */
        static rank(message) {
            if (!(message.complete && message.intact)) return 0;
            return Catalog.parityClean(message.data) ? 2 : 1;
        }

        /** A compact key for a record's bytes, to count the copies that read them alike. */
        static contentKey(data) {
            let hash = 2166136261;
            for (const byte of data) hash = Math.imul(hash ^ (byte & 0x7F), 16777619);
            return `${data.length}:${hash >>> 0}`;
        }

        static takeMessage(entry, message) {
            entry.type = message.type;
            entry.records = message.records;
            entry.complete = message.complete;
            entry.data = message.data;
            entry.present = message.present;
            entry.representative = [message.data, message.present];
            entry.more_address = moreAddressFromExtensions(message.extensions, message.channel);
            // Teletext Rescue 1.2: an "intact" copy that still has bad-parity bytes supplies the header,
            // but its bytes go into the vote with the other copies instead of being taken as final
            entry.kept_rank = Catalog.rank(message);
            entry.kept_intact = entry.kept_rank === 2;
            entry.kept_whole = entry.kept_rank >= 1;       // complete and intact: as long as its record
        }

        /** The most bytes any of an entry's readings holds (its representative or a copy). */
        static heldUsable(entry) {
            let most = entry.representative ? usableCount(entry.representative) : 0;
            for (const copy of entry.copies) if (most < OUTLIER_MIN_JUDGED * 4) most = Math.max(most, usableCount(copy));
            return most;
        }

        /** Which content held under the message's identity it carries, or the next number for a new one. */
        contentOf(message) {
            const contents = this.identities.get(Catalog.identityKey(message)) || [];
            // Captions (§7.3.10.1): a caption's version names it only while it is on air, so every caption sent
            // under it is a different text. decode-orc keeps them as a stream; here they stay one record per version.
            if (isPresentation(message.type) && message.flags.caption && (message.attested || message.type === 1)) {
                return contents.length ? contents[0] : 0;
            }
            let next = 0, best = null, bestAgreement = null;
            const copy = [message.data, message.present], copyWhole = message.complete && message.intact;
            // A content that shares too few bytes with the copy to judge it agrees with anything: a content judged is
            // taken before it, and a near-empty content (no reading of it holds 64 bytes) never takes a copy that
            // carries enough to be judged
            // (KWTV 1985-03-20: a "content" of near-empty copies under 000500000 v7 drew in copies of a dozen other
            // pages, the Wherehouse's Top 10 Video Sales among them, each agreeing perfectly with its nine bytes)
            const judged = ([compared]) => compared >= OUTLIER_MIN_JUDGED;
            const copyJudgeable = usableCount(copy) >= OUTLIER_MIN_JUDGED * 4;
            for (const content of contents) {
                next = Math.max(next, content + 1);
                if (!message.aligned) { if (best === null) best = content; continue; }
                const entry = this.entries.get(`${Catalog.identityKey(message)},${content}`);
                let agreement = sameContent(entry.representative, entry.kept_whole, copy, copyWhole);
                for (let held = 0; (!agreement || !judged(agreement)) && held < entry.copies.length; held++) {
                    const other = sameContent(entry.copies[held], false, copy, false);
                    if (other && (!agreement || (judged(other) && !judged(agreement)))) agreement = other;
                }
                if (!agreement) continue;
                if (!judged(agreement) && copyJudgeable) continue;
                if (best === null || bestAgreement === null || (judged(agreement) && !judged(bestAgreement)) ||
                    (judged(agreement) === judged(bestAgreement) && agreesBetter(agreement, bestAgreement))) { best = content; bestAgreement = agreement; }
            }
            // A long series that lost a tenth of itself or more (whole groups of it) can't be told from the copies of it
            // held: it is one more of them, as a copy out of step is, and not a content of its own (KCTV 1985-08-25
            // received its 46,000-byte record 26 times, no two with the same groups missing)
            if (best === null && contents.length && message.data.length >= LONG_SERIES_BYTES) {
                let lost = 0;
                for (const level of message.present) if (!level) lost++;
                if (lost * 10 >= message.data.length) { message.aligned = false; return contents[0]; }
            }
            return best === null ? next : best;
        }

        merge(message) {
            const identity = Catalog.identityKey(message), content = this.contentOf(message), key = `${identity},${content}`;
            // §5.2.2 reserves types 4 to 15: a copy carrying one had its header misread and names nothing as transmitted
            const attested = message.attested && message.type <= 3, headerAttested = message.header_attested && message.type <= 3;
            let entry = this.entries.get(key);
            const rank = Catalog.rank(message), good = rank === 2;
            if (!entry) {
                entry = {
                    channel: message.channel, address: message.address, version: message.version, long_form: message.long_form,
                    content, first: message.clock, seen: 0, intact_n: 0, attested_n: 0, header_attested_n: 0,
                    flags_set: Object.fromEntries(FLAG_TALLY.map((name) => [name, 0])),
                    flags_att: Object.fromEntries(FLAG_TALLY.map((name) => [name, 0])),
                    types: new Array(16).fill(0), types_att: new Array(16).fill(0),
                    copies: [], kept_intact: false, kept_whole: false, kept_rank: 0
                };
                Catalog.takeMessage(entry, message);
                this.entries.set(key, entry);
                if (!this.identities.has(identity)) this.identities.set(identity, []);
                this.identities.get(identity).push(content);
            } else if (!entry.intactDisagree &&
                (rank > entry.kept_rank || (rank === entry.kept_rank && message.data.length > entry.data.length))) {
                Catalog.takeMessage(entry, message);
            }
            // JS-only: a copy can pass every packet's check and still be wrong (two bits misread down one column of a
            // packet pass its suffix check). Where two intact copies differ, neither stands for the record: every copy
            // seen is voted, the intact ones with the rest (WCIA 1990's master index: one of its two intact copies read
            // a LINE as DOMAIN, and taken as the record, it drew a blank screen; on CBS 1985-06-29 most pages arrived
            // "intact" in a dozen or more different readings)
            const voter = [message.data, message.present];
            if (good) {
                if (!entry.intactCopies) entry.intactCopies = [];
                if (entry.intactCopies.length < MAX_COPIES) entry.intactCopies.push(voter);
            }
            const keep = (list) => { if (list.length >= MAX_COPIES) list.shift(); list.push(voter); };
            // (not captions: a caption's version is reused by every caption it carries, each intact and each different)
            if (good && !message.flags.caption && message.type !== 1) {
                if (!entry.intactReadings) entry.intactReadings = new Set();
                entry.intactReadings.add(Catalog.contentKey(message.data));
                if (entry.intactReadings.size > 1 && !entry.intactDisagree) {
                    entry.intactDisagree = true;
                    entry.kept_intact = false;
                    entry.kept_rank = 1;
                    entry.copies = [...(entry.spareCopies || [])];
                    entry.spareCopies = null;
                }
            }
            if (entry.intactDisagree) { if (message.aligned || good) keep(entry.copies); }
            else if (good) {
                // The copies seen so far are kept aside too, should a later intact copy disagree with this one
                if (!entry.spareCopies) entry.spareCopies = entry.copies.slice(-MAX_COPIES);
                entry.copies = [];
                keep(entry.spareCopies);
            }
            else if (!entry.kept_intact && message.aligned) keep(entry.copies);
            else if (message.aligned) keep(entry.spareCopies || (entry.spareCopies = []));
            for (const name of FLAG_TALLY) {
                if (message.flags[name]) {
                    entry.flags_set[name]++;
                    if (attested) entry.flags_att[name]++;
                }
            }
            entry.types[message.type & 0xF]++;
            if (attested) entry.types_att[message.type & 0xF]++;
            entry.last = message.clock;
            entry.seen++;
            entry.intact_n += message.complete && message.intact ? 1 : 0;
            entry.attested_n += attested ? 1 : 0;
            entry.header_attested_n += headerAttested ? 1 : 0;
        }

        /** The type most appearances carried (those that named the identity as transmitted, where any did). */
        static votedType(entry) {
            const types = entry.attested_n > 0 ? entry.types_att : entry.types;
            let chosen = entry.type, most = types[chosen & 0xF];
            for (let type = 0; type < 16; type++) if (types[type] > most) { most = types[type]; chosen = type; }
            return chosen;
        }

        /** What an entry's copies say its record is: their vote, or the kept copy. */
        static viewOf(entry) {
            if (!entry.copies.length) return entry.representative;
            const [data, present] = Catalog.votedCopies(entry);
            return [data, present];
        }

        /** The vote over an entry's copies, kept until its copies change (it is asked for more than once). */
        static votedCopies(entry) {
            const { copies } = entry, cached = entry.voteCache;
            if (cached && cached.copies === copies && cached.length === copies.length &&
                cached.first === copies[0] && cached.last === copies[copies.length - 1]) return cached.result;
            const result = voteRecord(copies);
            entry.voteCache = { copies, length: copies.length, first: copies[0], last: copies[copies.length - 1], result };
            return result;
        }

        /**
         * JS-only: where intact copies disagree, the record is voted from them alone, byte by byte; where they tie, the
         * other copies break the tie, and failing that the grammar (the copies whose checks failed carry the most
         * misreadings of all: on CBS 1985-06-29, voted in, they turned the EVTV ad to stripes, took the BASF ad's
         * background and the Eurythmics ad's face). Null where the intact copies are of different lengths.
         */
        static votedIntact(entry) {
            const INTACT_VOTE_MIN_OTHERS = 8, INTACT_VOTE_MAX_TRIALS = 24, INTACT_VOTE_STRONG = 5, outvoted = [];
            const intact = entry.intactCopies || [];
            if (intact.length < 2) return null;
            const length = intact[0][0].length;
            if (intact.some(([data]) => data.length !== length)) return null;
            const others = entry.copies.filter(([data]) => data.length === length && !intact.some(([held]) => held === data));
            const data = [], ties = [], split = [];
            for (let i = 0; i < length; i++) {
                const counts = new Map();
                for (const [held] of intact) counts.set(held[i], (counts.get(held[i]) || 0) + 1);
                let most = 0;
                for (const count of counts.values()) most = Math.max(most, count);
                let leaders = [...counts].filter(([, count]) => count === most).map(([byte]) => byte);
                if (leaders.length > 1) {
                    // The other copies break the tie, where they favor one of the readings
                    const support = leaders.map((byte) => others.filter(([held, present]) => present[i] && held[i] === byte).length);
                    const best = Math.max(...support);
                    const kept = leaders.filter((byte, k) => support[k] === best);
                    if (kept.length < leaders.length) leaders = kept;
                }
                data.push(leaders[0]);
                if (leaders.length > 1) ties.push([i, leaders]);
                else {
                    // A reading held by a third of the intact copies or more, the grammar may prefer
                    const runnerUp = [...counts].filter(([byte]) => byte !== leaders[0]).sort((a, b) => b[1] - a[1])[0];
                    if (runnerUp && runnerUp[1] * 3 >= intact.length && ODD_PARITY[runnerUp[0] & 0xFF]) split.push([i, [leaders[0], runnerUp[0]]]);
                }
            }
            // JS-only: where the vote over all the copies reads a byte otherwise, and the other copies hold its reading
            // eight times or more, half again as often as the intact copies' and four times for each intact copy holding
            // theirs, the grammar may take the vote's reading: intact copies can share a misread their checks let through (KSLA
            // 1986-07-01's US Weather state lines, page 01101: 2 of 3 intact copies read SET LINE 0x2A as 0x4A, as 18
            // other copies did, against 35; two lines ran across the map)
            const voted = others.length >= INTACT_VOTE_MIN_OTHERS ? Catalog.votedCopies(entry)[0] : null;
            if (voted && voted.length === length) {
                for (let i = 0; i < length; i++) {
                    const mine = data[i], theirs = voted[i];
                    if (mine === theirs) continue;
                    let forTheirs = 0, forMine = 0, intactMine = 0;
                    for (const [held, present] of others) {
                        if (!present[i]) continue;
                        if (held[i] === theirs) forTheirs++; else if (held[i] === mine) forMine++;
                    }
                    for (const [held] of intact) if (held[i] === mine) intactMine++;
                    if (forTheirs < INTACT_VOTE_MIN_OTHERS || forTheirs < 4 * intactMine) continue;
                    // (five times as many as hold theirs: taken outright, as an overwhelming vote overrules a lone
                    // intact copy; KSLA 1986-07-01's AL West eagle, 3 intact copies against 50 others)
                    if (forTheirs >= INTACT_VOTE_STRONG * forMine) {
                        data[i] = theirs;
                        for (let t = ties.length - 1; t >= 0; t--) if (ties[t][0] === i) ties.splice(t, 1);
                        for (let t = split.length - 1; t >= 0; t--) if (split[t][0] === i) split.splice(t, 1);
                        continue;
                    }
                    if (2 * forTheirs >= 3 * forMine) outvoted.push([i, theirs]);
                }
            }
            // JS-only: where the intact copies split, a third of them or more holding another reading, the grammar
            // settles it as it does for contested votes (KSLA 1986-07-01's National Weather sun: SETLINE's third
            // coordinate byte, 0x58, read as LINE 0xA8 by most of its 11 intact copies; the sun's last two rays ran
            // to the corner of the screen)
            let settled = ties.length ? settleTiesByGrammar(data, ties) : data;
            // (the vote's readings are tried one by one, wherever the problem they take away is found: a misread
            // opcode is often blamed at the command before it)
            if (outvoted.length) {
                let [severe, problems] = grammarProblems(settled);
                for (const [i, theirs] of outvoted.slice(0, INTACT_VOTE_MAX_TRIALS)) {
                    if (!problems) break;
                    const trial = [...settled];
                    trial[i] = theirs;
                    const [trialSevere, trialProblems] = grammarProblems(trial);
                    if (trialSevere <= severe && trialProblems < problems) { settled = trial; severe = trialSevere; problems = trialProblems; }
                }
            }
            const stillSplit = split.filter(([i, [mine]]) => settled[i] === mine);
            return stillSplit.length ? settleContestedByGrammar(settled, stillSplit) : settled;
        }

        /**
         * JS-only: a lone intact copy can carry a misread its checks let through. Where three or more of the other
         * copies, all holding the byte, agree on another reading, theirs is taken (CBS 1985-06-29's KKGO ad: its one
         * intact copy read "America's" as "Hmerica's"). Where only most of them agree, the grammar settles it.
         */
        static overruledIntact(data, spare) {
            const others = spare.filter(([held]) => held.length === data.length && held !== data);
            if (others.length < OVERRULE_MIN_COPIES) return data;
            let result = data;
            const contested = [];
            for (let i = 0; i < data.length; i++) {
                // The reading most of the copies that received the byte hold, where nine in ten hold it (all of them,
                // where there are only a few: a stray reading or two among dozens of copies is a tape's noise)
                const counts = new Map();
                let received = 0;
                for (const [held, present] of others) {
                    if (!present[i] || !ODD_PARITY[held[i] & 0xFF]) continue;     // a reading failing parity is no vote
                    received++;
                    counts.set(held[i], (counts.get(held[i]) || 0) + 1);
                }
                let first = null, agree = 0;
                for (const [value, count] of counts) if (count > agree) { first = value; agree = count; }
                if (first === null || first === data[i]) continue;
                if (agree < OVERRULE_MIN_COPIES || !ODD_PARITY[first & 0xFF]) continue;
                // Where most of them, but fewer than nine in ten, hold another reading, the grammar decides: unless
                // two thirds of them hold it, eight at least, and five times as many as hold the intact copy's (WDBJ
                // 1988-12-17's index: its lone intact copy read two SOs, 0x0E, as 0x16, against 32 and 36 of the other
                // copies to 4 and 6; the grammar let the SYN stand, and the menu's POINT SET was drawn as text)
                const mine = counts.get(data[i]) || 0;
                const overwhelming = agree >= OVERRULE_STRONG_COPIES && agree * 3 >= received * 2 && agree >= OVERRULE_STRONG_FACTOR * mine;
                if (agree < received * OVERRULE_SHARE && !overwhelming) {
                    if (agree * 2 > received) contested.push([i, [data[i], first]]);
                    continue;
                }
                if (result === data) result = [...data];
                result[i] = first;
            }
            // (CBS 1992-05-01 KLFY page 000: two 0x2A, LINE, read as 0x52 in one packet, which cancelled out in its
            // check, so the lone intact copy and a quarter of the others drew the HEADLINES ribbon's strokes as long
            // lines across the page; two thirds of the copies read LINE)
            return contested.length ? settleContestedByGrammar(result, contested) : result;
        }

        static addTallies(target, source) {
            target.seen += source.seen;
            target.intact_n += source.intact_n;
            target.header_attested_n += source.header_attested_n;
            for (const name of FLAG_TALLY) target.flags_set[name] += source.flags_set[name];
            for (let type = 0; type < 16; type++) target.types[type] += source.types[type];
            target.first = Math.min(target.first, source.first);
            target.last = Math.max(target.last, source.last);
        }

        /** A misreading's appearances and copies go to the record it was a misreading of (into the room left). */
        static foldInto(target, misread) {
            Catalog.addTallies(target, misread);
            if (target.kept_intact) return;
            for (const copy of misread.copies) {
                if (target.copies.length >= MAX_COPIES) break;
                target.copies.push(copy);
            }
        }

        /** Two contents found to be one: the later one's appearances and copies join the earlier. */
        static absorb(target, source) {
            Catalog.addTallies(target, source);
            target.attested_n += source.attested_n;
            for (const name of FLAG_TALLY) target.flags_att[name] += source.flags_att[name];
            for (let type = 0; type < 16; type++) target.types_att[type] += source.types_att[type];
            if (source.kept_intact && !target.kept_intact) {
                for (const field of ['type', 'records', 'complete', 'data', 'present', 'representative', 'more_address',
                    'kept_rank', 'kept_intact', 'kept_whole', 'long_form']) target[field] = source[field];
                // JS-only: the copies the target held are kept aside, to overrule the intact copy where they agree
                // on another reading (CBS 1984-10-02's Weather Watch: the 185 copies reading a polygon's "b" and DEL
                // were set aside for one intact copy that read TEXT and SELECT COLOR there, and the page drew in
                // the wrong colors)
                target.spareCopies = target.copies.concat(source.spareCopies || []).slice(-MAX_COPIES);
                target.copies = [];
            } else if (!target.kept_intact) {
                target.copies = target.copies.concat(source.copies);
                if (target.copies.length > MAX_COPIES) target.copies = target.copies.slice(target.copies.length - MAX_COPIES);
            }
        }

        /** Once every copy is in, contents of one identity that turn out to be one page are joined. */
        joinContents() {
            // JS-only: every stretch of NOVEL_RUN bytes the recording's contents hold, to tell a content that carries
            // something of its own from one spliced together from blocks found elsewhere (see below)
            const stretchKey = (data, from) => String.fromCharCode(...data.slice(from, from + NOVEL_RUN).map((byte) => byte & 0x7F));
            const stretchHolders = new Map();
            for (const [key, entry] of this.entries) {
                const [data, present] = Catalog.viewOf(entry);
                for (let i = 0; i + NOVEL_RUN <= data.length; i++) {
                    let usable = true;
                    for (let k = i; k < i + NOVEL_RUN && usable; k++) usable = salvageUsable(data, present, k);
                    if (!usable) continue;
                    const stretch = stretchKey(data, i), holder = stretchHolders.get(stretch);
                    if (holder === undefined) stretchHolders.set(stretch, key); else if (holder !== key) stretchHolders.set(stretch, null);
                }
            }
            // Text a content alone carries: its bytes read as text that no stretch found in another content covers
            const novelText = (key, data, present) => {
                const covered = new Uint8Array(data.length), usable = new Uint8Array(data.length);
                for (let i = 0; i < data.length; i++) usable[i] = salvageUsable(data, present, i) ? 1 : 0;
                for (let i = 0; i + NOVEL_RUN <= data.length; i++) {
                    let ok = true;
                    for (let k = i; k < i + NOVEL_RUN && ok; k++) ok = usable[k] === 1;
                    if (!ok) continue;
                    const holder = stretchHolders.get(stretchKey(data, i));
                    if (holder === null || (holder !== undefined && holder !== key)) covered.fill(1, i, i + NOVEL_RUN);
                }
                const roles = readRoles(data);
                let novel = 0, text = 0;
                for (let i = 0; i < data.length; i++) {
                    if (!usable[i] || covered[i]) continue;
                    novel++;
                    if (roles[i] === ROLE_TEXT) text++;
                }
                return [novel, text];
            };
            for (const [identity, contents] of this.identities) {
                if (contents.length < 2) continue;
                const keys = contents.map((content) => `${identity},${content}`);
                const views = new Array(keys.length).fill(null);
                const view = (index) => {
                    if (!views[index]) views[index] = Catalog.viewOf(this.entries.get(keys[index]));
                    return views[index];
                };
                const joined = new Array(keys.length).fill(false);
                for (let later = 1; later < keys.length; later++) {
                    const source = this.entries.get(keys[later]);
                    for (let earlier = 0; earlier < later; earlier++) {
                        if (joined[earlier]) continue;
                        const target = this.entries.get(keys[earlier]);
                        // A copy given holes for blocks it never lost runs two or three blocks late: look that far too
                        if (sameContent(view(earlier), target.kept_whole, view(later), source.kept_whole) ||
                            sameContent(view(earlier), target.kept_whole, view(later), source.kept_whole, JOIN_WINDOW_SLIP)) {
                            Catalog.absorb(target, source);
                            views[earlier] = null;
                            joined[later] = true;
                            break;
                        }
                    }
                }
                // JS-only: a content that never arrived intact and was seen less often than the identity's most-seen
                // content is that page's damaged copies, not another page, when it lost bytes or shares its layout (both,
                // unless it was seen at most a fifth as often) (on the samples nearly all such
                // contents are copies that lost a stretch of packets). It is no longer listed. Its copies join the main
                // content's vote only when they are as long as it and it was seen at most a fifth as often (where it was seen
                // nearly as often, its damaged copies would outvote the few good ones): a copy a block longer or shorter has its bytes out of
                // place from the damage on, and voted in where few copies hold a byte it does harm.
                let main = -1;
                keys.forEach((key, index) => {
                    if (joined[index]) return;
                    if (main < 0 || this.entries.get(key).seen > this.entries.get(keys[main]).seen) main = index;
                });
                const mainEntry = this.entries.get(keys[main]);
                keys.forEach((key, index) => {
                    if (joined[index] || index === main) return;
                    const entry = this.entries.get(key);
                    if (entry.seen > mainEntry.seen) return;
                    // An intact content is another page, unless it is a rare copy spliced from this page's start and
                    // another page's bytes (splicedFromOthers)
                    if (entry.intact_n > 0) {
                        if (!this.splicedFromOthers(entry, mainEntry, identity)) return;
                        Catalog.absorb(mainEntry, { ...entry, copies: [], kept_intact: false, intact_n: 0 });
                        joined[index] = true;
                        return;
                    }
                    // Only a content that lost at least a packet's worth of bytes is taken for damage: one that arrived
                    // whole but reads differently is another page (a session screen, an updated edition)
                    const [minorData, minorPresent] = Catalog.viewOf(entry), [mainData, mainPresent] = Catalog.viewOf(mainEntry);
                    let lostBytes = 0;
                    for (let i = 0; i < minorData.length; i++) if (minorPresent && i < minorPresent.length && minorPresent[i] === 0) lostBytes++;
                    const sameLength = minorData.length === mainData.length;
                    // ... or that is about as long as the main content and shares its layout (a quarter or more of the
                    // bytes both hold, where pages that differ share a few percent): a copy with blocks misplaced or misread
                    let sharesLayout = false, damagedLayout = false;
                    if (Math.abs(minorData.length - mainData.length) <= Math.max(28, mainData.length * 0.06)) {
                        let judged = 0, agreed = 0;
                        for (let i = 0; i < Math.min(minorData.length, mainData.length); i++) {
                            if (!salvageUsable(minorData, minorPresent, i) || !salvageUsable(mainData, mainPresent, i)) continue;
                            judged++;
                            if ((minorData[i] & 0x7F) === (mainData[i] & 0x7F)) agreed++;
                        }
                        sharesLayout = judged >= 64 && agreed * 4 >= judged;
                        // Losses blur the layout: with a stretch lost, a sixth or more of the bytes agreeing will do
                        damagedLayout = judged >= 64 && agreed * 100 >= judged * 15;
                    }
                    // Seen at most a fifth as often, losses or a shared layout are enough; seen nearly as often (both
                    // rare), it takes losses and a layout the damage left recognizable
                    const rare = entry.seen * 5 <= mainEntry.seen;
                    // ... but not a rare one received whole that reads, where no other content holds its bytes, as
                    // a story of its own: a spliced or misplaced copy is made of blocks other contents hold, and what is
                    // new in a damaged one is drawing code gone wrong; a page revised on the air has new text (CBS
                    // 1992-04-06: UPI News Briefs 002 to 0206 sent two or three stories each under one version, the later
                    // ones seen a tenth as often, and only the first was listed)
                    if (rare && lostBytes === 0 && entry.seen >= NOVEL_MIN_SEEN) {
                        const [novel, text] = novelText(key, minorData, minorPresent);
                        if (text >= NOVEL_MIN_TEXT && text * 100 >= novel * NOVEL_TEXT_PERCENT) return;
                    }
                    // ... or, however often seen, exactly as long as the main content with its layout shared: a page
                    // revised on the air changes length, while a recording whose packets are often misread (WCBS April
                    // 1985) gathers its spliced copies, which keep the length, into a content of their own
                    const spliced = sameLength && sharesLayout;
                    // ... or, seen at most a fifth as often, a cut-short copy: shorter than the main content, its bytes
                    // agreeing with the main content's from the start for the most part (CBS 1991-05-26: a lone copy of
                    // World Cities' 01405, 111 of its 435 bytes with its record header read into the start, was listed as
                    // an edition, and drawn over the pages before it, it laid black bars over them)
                    let cutShort = false;
                    if (rare && minorData.length < mainData.length) {
                        let judged = 0, agreed = 0;
                        for (let i = 0; i < minorData.length; i++) {
                            if (!salvageUsable(minorData, minorPresent, i) || !salvageUsable(mainData, mainPresent, i)) continue;
                            judged++;
                            if ((minorData[i] & 0x7F) === (mainData[i] & 0x7F)) agreed++;
                        }
                        cutShort = judged >= 64 && agreed * 10 >= judged * 6;
                    }
                    if (rare ? lostBytes < 27 && !sharesLayout && !cutShort : (lostBytes < 27 || !damagedLayout) && !spliced) return;
                    // Its copies only fill the room the main content's own copies leave: appended, they would push the
                    // main content's out of the 64 kept (CBS 1984-02-27 page 041: 46 copies with a block of packets
                    // misplaced outvoted the page's good ones)
                    Catalog.absorb(mainEntry, { ...entry, copies: [], kept_intact: false });
                    if (sameLength && rare && !mainEntry.kept_intact) {
                        for (const copy of entry.copies) {
                            if (mainEntry.copies.length >= MAX_COPIES) break;
                            mainEntry.copies.push(copy);
                        }
                    }
                    joined[index] = true;
                });
                const renumbered = [];
                keys.forEach((key, index) => {
                    const entry = this.entries.get(key);
                    this.entries.delete(key);
                    if (joined[index]) return;
                    entry.content = renumbered.length;
                    renumbered.push(entry);
                });
                renumbered.forEach((entry) => this.entries.set(`${identity},${entry.content}`, entry));
                this.identities.set(identity, renumbered.map((entry) => entry.content));
            }
        }

        /**
         * JS-only: a content seen once or twice, whose packets all passed their checks, that is this page's main content
         * from the start and then, word for word, another page's bytes from some point on: packets of two pages joined
         * into one copy (WFMY 1989-02-19: one copy of page 018, the "Stay tuned" page, ran on after its first 794 bytes
         * into 459 bytes of News Update page 002, and was listed as an edition: the ExtraVision logo with the RUSHDIE
         * story's heading and a line of drawing code read as text across it).
         */
        splicedFromOthers(entry, mainEntry, identity) {
            if (entry.seen > SPLICE_MAX_SEEN || entry.seen * 5 > mainEntry.seen) return false;
            const [data] = Catalog.viewOf(entry), [mainData] = Catalog.viewOf(mainEntry);
            if (!data || !mainData) return false;
            const seven = (bytes) => Array.from(bytes, (byte) => byte & 0x7F);
            const mine = seven(data), main = seven(mainData);
            // The stretch from the start the main content holds (but for a misread byte here and there): up to where
            // the two stop agreeing on most of a packet's worth of bytes
            let from = 0;
            for (; from < mine.length && from < main.length; from++) {
                let agreed = 0, judged = 0;
                for (let k = from; k < from + SPLICE_WINDOW && k < mine.length && k < main.length; k++) { judged++; if (mine[k] === main[k]) agreed++; }
                if (agreed * 2 < judged) break;
            }
            while (from > 0 && mine[from - 1] !== main[from - 1]) from--;
            if (from < SPLICE_MIN_BYTES || mine.length - from < SPLICE_MIN_BYTES) return false;
            // ... and the rest, from a packet's worth of bytes on (where they part, both pages may hold the same
            // bytes, "CBS EXTRAVISION" at the top of each), held by a content of another page
            const tail = mine.slice(from + SPLICE_WINDOW);
            if (tail.length < SPLICE_MIN_BYTES) return false;
            const probe = String.fromCharCode(...tail.slice(0, SPLICE_PROBE));
            for (const [key, other] of this.entries) {
                if (other === entry || other === mainEntry || key.startsWith(`${identity},`)) continue;
                const [otherData] = Catalog.viewOf(other);
                if (!otherData || otherData.length < tail.length) continue;
                const text = String.fromCharCode(...seven(otherData));
                for (let at = text.indexOf(probe); at >= 0; at = text.indexOf(probe, at + 1)) {
                    let agreed = 0, judged = 0;
                    for (let k = 0; k < tail.length && at + k < text.length; k++) { judged++; if (text.charCodeAt(at + k) === tail[k]) agreed++; }
                    if (judged >= tail.length * 0.9 && agreed >= judged * 0.95) return true;
                }
            }
            return false;
        }

        /**
         * A version seen a handful of times inside the span of another version of the same address seen twenty
         * times as often, and carrying its bytes, is that version with its version nibble misread (§5.2.7.2).
         */
        foldMisreadVersions() {
            for (const [rareKey, rare] of [...this.entries]) {
                if (!this.entries.has(rareKey)) continue;
                let into = null, intoShare = 0;
                for (const [key, main] of this.entries) {
                    if (main.channel !== rare.channel || main.address !== rare.address || main.version === rare.version) continue;
                    if (main.seen < MISREAD_VERSION_MIN_MAIN || main.seen < MISREAD_VERSION_RATIO * rare.seen ||
                        rare.first < main.first || rare.last > main.last) continue;
                    const share = voteAgreement(Catalog.viewOf(rare), Catalog.viewOf(main));
                    if (share >= MISREAD_VERSION_AGREEMENT && share > intoShare) { into = key; intoShare = share; }
                }
                if (into === null) continue;
                Catalog.foldInto(this.entries.get(into), rare);
                this.removeEntry(rareKey);
            }
        }

        removeEntry(key) {
            const entry = this.entries.get(key);
            if (!entry) return;
            this.entries.delete(key);
            const identity = Catalog.identityKey(entry), contents = this.identities.get(identity);
            if (contents) {
                const left = contents.filter((content) => content !== entry.content);
                if (left.length) this.identities.set(identity, left); else this.identities.delete(identity);
            }
        }

        /** A record no copy named as transmitted is kept as a page of its own only if it reads as one. */
        static keepable(entry, view) {
            if (Catalog.votedType(entry) > 3) return false;
            if (usableCount(view) < IDENTITY_MIN_JUDGED) return false;
            if (entry.kept_whole) return true;
            // Copies of several pages misread onto one name agree with their vote but not with one another
            for (let a = 0; a < entry.copies.length; a++) {
                for (let b = a + 1; b < entry.copies.length; b++) if (copiesAgree(entry.copies[a], entry.copies[b])) return true;
            }
            return false;
        }

        static keptByItsHeader(entry, view) {
            return entry.header_attested_n > 0 && Catalog.votedType(entry) <= 3 && usableCount(view) >= IDENTITY_MIN_JUDGED;
        }

        /** Identities never received cleanly: fold into the page they carry, keep, or drop (decode-orc PR #328). */
        reconcile() {
            this.joinContents();
            this.foldMisreadVersions();
            const identityDigits = (entry) => {
                const digits = [(entry.channel >> 8) & 0xF, (entry.channel >> 4) & 0xF, entry.channel & 0xF];
                for (let bits = 32; bits >= 0; bits -= 4) digits.push(shiftRight(entry.address, bits) % 16);
                digits.push(entry.version & 0xF);
                return digits;
            };
            const keys = [...this.entries.keys()].sort((x, y) => {
                const p = this.entries.get(x), q = this.entries.get(y);
                return p.channel - q.channel || p.address - q.address || p.version - q.version || p.content - q.content;
            });
            const entries = keys.map((key) => this.entries.get(key));
            const digits = entries.map(identityDigits);
            const trusted = entries.map((entry) => entry.attested_n > 0);
            const result = { folded: 0, dropped: 0, kept: 0, misaddressed: 0 };
            if (!trusted.some(Boolean)) return result;
            const views = entries.map((entry) => Catalog.viewOf(entry));
            const agreementOf = (u, a) => {
                if (!views[u][0].length || !views[a][0].length) return NaN;
                if (u === a) return Catalog.keepable(entries[u], views[u]) ? 1 : NaN;
                return voteAgreement(views[u], views[a]);
            };
            const singleDigitNeighbor = (index) => {
                let found = null;
                for (let other = 0; other < entries.length; other++) {
                    if (!trusted[other] || misnamed[other] !== null) continue;
                    let differences = 0;
                    for (let d = 0; d < digits[index].length && differences <= 1; d++) {
                        if (digits[index][d] !== digits[other][d]) differences++;
                    }
                    if (differences !== 1) continue;
                    if (found !== null) return null;     // ambiguous: two neighbors
                    found = other;
                }
                return found;
            };
            // JS-only: a page named as transmitted only once or twice, whose bytes are another named page's (nine in
            // ten agreeing) seen ten times as often under the same version, its address a digit away, is that page
            // with its address misread past what the header's code caught (CBS 1984-02-27: a copy of page 009 read as
            // 029, where the real page 029 lost its header)
            const misnamed = entries.map((entry, i) => {
                if (!trusted[i] || entry.seen > MISNAMED_MAX_SEEN || entry.intact_n > 0) return null;
                let found = null;
                entries.forEach((other, j) => {
                    if (j === i || !trusted[j] || other.channel !== entry.channel || other.version !== entry.version ||
                        other.seen < MISNAMED_SEEN_RATIO * entry.seen) return;
                    let differences = 0;
                    for (let d = 0; d < digits[i].length; d++) if (digits[i][d] !== digits[j][d]) differences++;
                    if (differences !== 1) return;
                    if (views[i][0].length !== views[j][0].length || !(agreementOf(i, j) >= MISNAMED_AGREEMENT)) return;
                    if (found === null || other.seen > entries[found].seen) found = j;
                });
                return found;
            });
            const anchor = trusted.map((isTrusted, i) => isTrusted && misnamed[i] === null);
            const untrusted = entries.map((_, i) => i).filter((i) => !trusted[i])
                .sort((x, y) => entries[y].seen - entries[x].seen);
            const verdicts = new Array(entries.length).fill(null);
            for (const u of untrusted) {
                let match = null, matchAgreement = 0, ambiguous = false;
                for (let a = 0; a < entries.length; a++) {
                    if (!anchor[a] || a === u) continue;
                    const agree = agreementOf(u, a);
                    if (!(agree >= SAME_IDENTITY_CONTENT)) continue;
                    const better = match === null || agree > matchAgreement ||
                        (agree === matchAgreement && entries[a].seen > entries[match].seen);
                    if (better) { match = a; matchAgreement = agree; ambiguous = false; }
                    else if (agree === matchAgreement && entries[a].seen === entries[match].seen) ambiguous = true;
                }
                const neighbor = singleDigitNeighbor(u);
                if (match !== null && !ambiguous) verdicts[u] = ['fold', match];
                else if (match === null && entries[u].seen >= 2 && !Number.isNaN(agreementOf(u, u))) {
                    verdicts[u] = ['keep'];
                    anchor[u] = true;
                } else if (neighbor !== null) verdicts[u] = ['fold', neighbor];
                else verdicts[u] = ['drop'];
            }
            // The service's own data channel: the one most identities named as transmitted are on
            const attestedOnChannel = new Map(), named = new Set();
            entries.forEach((entry, i) => {
                if (!trusted[i]) return;
                attestedOnChannel.set(entry.channel, (attestedOnChannel.get(entry.channel) || 0) + 1);
                named.add(Catalog.identityKey(entry));
            });
            let serviceChannel = 0, mostAttested = 0;
            for (const [channel, count] of [...attestedOnChannel].sort((x, y) => x[0] - y[0])) {
                if (count > mostAttested) { serviceChannel = channel; mostAttested = count; }
            }
            for (const u of untrusted) {
                // A sighting folded into another page built on its layout would only blend the two
                if (verdicts[u][0] === 'fold' && viewsDifferAsPages(views[verdicts[u][1]], views[u])) verdicts[u] = ['drop'];
                if (verdicts[u][0] === 'drop' && entries[u].channel === serviceChannel && !named.has(Catalog.identityKey(entries[u])) &&
                    Catalog.keptByItsHeader(entries[u], views[u])) verdicts[u] = ['keep'];
            }
            // A record on another data channel, never intact, whose address and version a page of the service's
            // channel carries seen four times as often, is that page's packets misaddressed
            const standing = (i) => trusted[i] || verdicts[i][0] === 'keep';
            const misaddressed = entries.map((entry, i) => {
                if (entry.channel === serviceChannel || !standing(i) || entry.intact_n > 0) return false;
                let namesakeSeen = 0;
                entries.forEach((other, j) => {
                    if (other.channel === serviceChannel && other.address === entry.address && other.version === entry.version &&
                        standing(j)) namesakeSeen += other.seen;
                });
                return namesakeSeen >= MISADDRESSED_SEEN_RATIO * entry.seen;
            });
            for (const u of untrusted) if (verdicts[u][0] === 'fold' && misaddressed[verdicts[u][1]]) verdicts[u] = ['drop'];
            entries.forEach((entry, i) => {
                if (misnamed[i] === null || misaddressed[misnamed[i]]) return;
                Catalog.foldInto(entries[misnamed[i]], entry);
                result.folded++;
                this.removeEntry(keys[i]);
            });
            entries.forEach((entry, i) => {
                if (trusted[i] || misaddressed[i]) return;
                const [action, target] = verdicts[i];
                if (action === 'keep') { entry.unconfirmed = true; result.kept++; return; }
                if (action === 'fold') { Catalog.foldInto(entries[target], entry); result.folded++; } else result.dropped++;
                this.removeEntry(keys[i]);
            });
            entries.forEach((entry, i) => {
                if (!misaddressed[i]) return;
                result.misaddressed++;
                this.removeEntry(keys[i]);
            });
            return result;
        }

        records() {
            const entries = [...this.entries.values()];
            // Contents of one identity are listed most-seen first, so the page a service kept sending keeps the plain
            // name (000-004-v0) and a stray sighting with other contents comes after it as an edition (decode-orc
            // numbers them in order of arrival instead)
            entries.sort((a, b) => a.channel - b.channel || a.address - b.address || a.version - b.version ||
                b.seen - a.seen || a.content - b.content);
            const rank = new Map(), confusions = new Map(), readingsOf = new Map(), entryOf = new Map(), votedOf = new Map();
            // JS-only: an intact copy whose length nearly every other copy disagrees with is not the record: a group
            // can lose a whole packet and still pass every check (KDFW 1989-03-29 page 040: one intact copy of 881
            // bytes, 56 of 64 others 908; taken as the record, its missing packet joined a TEXT command to the menu
            // text, every space in it read as RESET, and the page came out blank). Its copies are voted instead.
            for (const entry of entries) {
                if (!entry.kept_intact || entry.intactDisagree || !entry.spareCopies || !isPresentation(entry.type)) continue;
                const lengths = new Map();
                for (const [copyData] of entry.spareCopies) lengths.set(copyData.length, (lengths.get(copyData.length) || 0) + 1);
                let commonLength = -1, commonCount = 0;
                for (const [length, count] of lengths) if (count > commonCount) { commonLength = length; commonCount = count; }
                const own = lengths.get(entry.data.length) || 0;
                if (commonLength === entry.data.length || commonCount < OVERRULE_MIN_COPIES) continue;
                if (commonCount * 3 < entry.spareCopies.length * 2 || own * 4 > entry.spareCopies.length) continue;
                entry.kept_intact = false;
                entry.kept_rank = 1;
                entry.copies = [...entry.spareCopies, ...(entry.intactCopies || [])].slice(-MAX_COPIES);
                entry.spareCopies = null;
                entry.voteCache = null;
            }
            const built = entries.map((entry) => {
                const { copies, representative, types, types_att, voteCache, intactReadings, spareCopies, intactCopies, ...fields } = entry;
                const record = { ...fields };
                entryOf.set(record, entry);
                const hasAttested = entry.attested_n > 0;
                const voters = hasAttested ? entry.attested_n : entry.seen;
                const flagCounts = hasAttested ? entry.flags_att : entry.flags_set;
                record.flags = Object.fromEntries(FLAGS_VOTED.map((name) => [name, flagCounts[name] * 2 > voters]));
                record.type = Catalog.votedType(entry);
                record.copies_voted = copies.length;
                // Kept for salvage, which settles a byte two copies split on where a run of a third agrees with one
                if (copies.length === 2) record.thin_copies = copies.map(([copyData, copyPresent]) => [copyData, copyPresent]);
                record.unconfirmed = !!entry.unconfirmed;
                // Pages sent under one identity with different contents are listed once per content, in order of arrival
                const identity = Catalog.identityKey(entry);
                rank.set(identity, (rank.get(identity) || 0) + 1);
                record.edition = rank.get(identity);
                record.editions = (this.identities.get(Catalog.identityKey(entry)) || [0]).length;
                const intactVote = entry.intactDisagree ? Catalog.votedIntact(entry) : null;
                if (intactVote) {
                    record.data = intactVote;
                    record.present = new Array(intactVote.length).fill(2);
                    record.copies_voted = 0;
                } else if (copies.length) {
                    const [data, present, ties, contested, alternatives] = Catalog.votedCopies(entry);
                    if (alternatives && alternatives.length) { readingsOf.set(record, alternatives); votedOf.set(record, data); }
                    record.data = ties && ties.length ? settleTiesByGrammar(data, ties) : data;
                    // JS-only: a byte the copies split evenly on is settled by the grammar as an outvoted reading is,
                    // where no severe problem called for it (CBS 1984-10-02's Kids' Time: POINT SET 0x24 or DC4 0x14,
                    // 29 copies each, and the menu under its title was drawn off the top of the screen)
                    if (ties && ties.length && copies.length >= TIE_SETTLE_MIN_COPIES && isPresentation(record.type)) {
                        const tiedPairs = ties.filter(([position]) => record.data[position] === data[position])
                            .map(([position, [winner, other]]) => [position, [winner, other]]);
                        if (tiedPairs.length) record.data = settleContestedByGrammar(record.data, tiedPairs);
                    }
                    if (contested && contested.length && isPresentation(record.type)) {
                        record.data = settleContestedByMotif(settleContestedByGrammar(record.data, contested), contested);
                        for (const [, [winner, runnerUp]] of contested) {
                            const a = winner & 0x7F, b = runnerUp & 0x7F, key = Math.min(a, b) * 128 + Math.max(a, b);
                            confusions.set(key, (confusions.get(key) || 0) + 1);
                        }
                    }
                    record.present = present;
                } else if (entry.kept_intact && record.data && entry.spareCopies && isPresentation(record.type)) {
                    record.data = Catalog.overruledIntact(record.data, entry.spareCopies);
                }
                record.addr_text = !entry.long_form ? addressText(entry.address) : toHex(entry.address, 9);
                record.purpose = reservedPurpose(entry.channel, entry.address);
                return record;
            });
            // (before the repairs below, which would work round the misread bytes)
            settleCancelledPairs(built, entryOf);
            // JS-only: the misreadings this recording makes again and again (the pairs its contested bytes split
            // between) are tried where every copy misread a byte alike, and the grammar left a problem just after it
            const partners = new Map();
            for (const [key, count] of confusions) {
                if (count < CONFUSION_MIN_COUNT) continue;
                const a = Math.floor(key / 128), b = key % 128;
                for (const [from, to] of [[a, b], [b, a]]) {
                    if (!partners.has(from)) partners.set(from, []);
                    partners.get(from).push([to, count]);
                }
            }
            for (const list of partners.values()) list.sort((p, q) => q[1] - p[1]);
            // JS-only: in a record received once or twice, a stretch no copy vouched for (it passed parity but not
            // its packet's check) is let go as lost where the drawing code reads better without it: a packet of
            // another page can be taken into a group where one of its own was lost (KLFY 1985-03-15's Wherehouse Home
            // Computing ad, one copy: half a packet of another page's line commands among the SYSTEMS squares drew a
            // line from the top of the screen to the bottom; decode-orc puts it after a hole, where it draws nothing)
            const STRAY_MIN_BYTES = 20, STRAY_MAX_SEEN = 2, STRAY_FIRST_BYTE = 64;
            const dropStrayPackets = (record) => {
                const present = record.present;
                if (!present || !present.length || (record.seen || 0) > STRAY_MAX_SEEN || !isPresentation(record.type)) return;
                // Only where it is the one such stretch: a record with several is a poor reception throughout, and
                // which of them is another page's is no longer to be told from how the code reads
                let stretches = 0;
                for (let at = 0; at < present.length; at++) if (present[at] === 1 && (at === 0 || present[at - 1] !== 1)) stretches++;
                if (stretches !== 1) return;
                let [bestSevere, bestProblems] = grammarProblems(record.data);
                if (!bestProblems) return;
                for (let at = 0; at < present.length; at++) {
                    if (present[at] !== 1) continue;
                    let end = at;
                    while (end < present.length && present[end] === 1) end++;
                    // (never the record's first packets, which set the page up: a stretch there that reads badly is
                    // still the page's colours and background, where letting it go leaves the page blank behind)
                    if (end - at >= STRAY_MIN_BYTES && at >= STRAY_FIRST_BYTE) {
                        const trial = [...record.data];
                        for (let k = at; k < end; k++) trial[k] = 0;
                        const [severe, problems] = grammarProblems(trial);
                        if (severe <= bestSevere && problems < bestProblems) {
                            record.data = trial;
                            record.present = [...present];
                            for (let k = at; k < end; k++) record.present[k] = 0;
                            bestSevere = severe; bestProblems = problems;
                        }
                    }
                    at = end;
                }
            };
            // JS-only: a record received only a few times is put right from its twin, a record received many more
            // times that holds the same drawing: where a grammar problem lies in a stretch of at most TWIN_MAX_SPAN
            // bytes that both hold the same TWIN_CONTEXT bytes on either side of, the twin's bytes are taken, when
            // that takes problems away and adds no severe one (WCCO 1985-02-20 sends its pages again under 000500000,
            // each version twice: one copy of the Dow Jones page had "$J^Y", a POINT SET, as "TE\x1EZ", and its
            // "Dow Jones" shadow was drawn at the corner of the screen; one of the Stock Report read the text size's
            // "d" as "$", and the shadow of its title was drawn small along the bottom)
            const TWIN_CONTEXT = 12, TWIN_MAX_SPAN = 8, TWIN_MIN_SEEN = 8, TWIN_SEEN_FACTOR = 4, TWIN_MAX_FIXES = 4;
            let twinRuns = null;
            const twinRunAt = (data, from) => String.fromCharCode(...data.slice(from, from + TWIN_CONTEXT).map((byte) => byte & 0x7F));
            const repairByTwin = (record, index) => {
                let best = record.data;
                let [bestSevere, bestProblems, , problemsAt] = grammarProblems(best);
                if (!bestProblems) return best;
                if (!twinRuns) {
                    twinRuns = new Map();
                    built.forEach((other, otherIndex) => {
                        if (!other.data || !isPresentation(other.type) || (other.seen || 0) < TWIN_MIN_SEEN) return;
                        for (let i = 0; i + TWIN_CONTEXT <= other.data.length; i++) {
                            const run = twinRunAt(other.data, i);
                            if (!twinRuns.has(run)) twinRuns.set(run, [otherIndex, i]);
                        }
                    });
                }
                const tried = new Set();
                for (let fixes = 0; fixes < TWIN_MAX_FIXES && bestProblems > 0; fixes++) {
                    let improved = false;
                    for (const problemAt of problemsAt.slice(0, 8)) {
                        for (let start = Math.max(TWIN_CONTEXT, problemAt - TWIN_MAX_SPAN + 1); start <= problemAt && !improved; start++) {
                            if (tried.has(start)) continue;
                            tried.add(start);
                            const found = twinRuns.get(twinRunAt(best, start - TWIN_CONTEXT));
                            if (!found) continue;
                            const [twinIndex, twinFrom] = found;
                            const twin = built[twinIndex];
                            if (twinIndex === index || (twin.seen || 0) < TWIN_SEEN_FACTOR * Math.max(1, record.seen || 1)) continue;
                            const offset = twinFrom + TWIN_CONTEXT - start;
                            for (let span = 1; span <= TWIN_MAX_SPAN; span++) {
                                const end = start + span;
                                if (end <= problemAt || end + TWIN_CONTEXT > best.length || end + offset + TWIN_CONTEXT > twin.data.length) continue;
                                if (twinRunAt(best, end) !== twinRunAt(twin.data, end + offset)) continue;
                                const trial = [...best];
                                for (let k = start; k < end; k++) trial[k] = twin.data[k + offset];
                                const [severe, problems, , at2] = grammarProblems(trial);
                                if (severe <= bestSevere && problems < bestProblems) {
                                    best = trial; bestSevere = severe; bestProblems = problems; problemsAt = at2; improved = true;
                                }
                                break;
                            }
                        }
                        if (improved) break;
                    }
                    if (!improved) break;
                }
                return best;
            };
            // Every run of SWAP_EVIDENCE bytes the recording's pages hold, to confirm a command put right
            const runs = new Map();
            const runAt = (data, from) => String.fromCharCode(...data.slice(from, from + SWAP_EVIDENCE).map((byte) => byte & 0x7F));
            built.forEach((record, index) => {
                if (!record.data || !isPresentation(record.type)) return;
                for (let i = 0; i + SWAP_EVIDENCE <= record.data.length; i++) {
                    const run = runAt(record.data, i);
                    if (!runs.has(run)) runs.set(run, index);
                    else if (runs.get(run) !== index) runs.set(run, -1);
                }
            });
            built.forEach((record, index) => {
                if (!record.data || !record.data.length || !isPresentation(record.type)) return;
                const seenElsewhere = (trial, from) => {
                    const holder = runs.get(runAt(trial, from));
                    return holder !== undefined && holder !== index;
                };
                // A record kept from an intact copy is repaired only where bits were swapped, which its packets'
                // checks can't catch: the parity bit and bit 6, or bits 6 and 5 where another record holds the result
                // Whether some copy of the record received `value` at `at`
                const entry = entryOf.get(record);
                // Whether the copies rule a reading out: SHIFT_SWAP_VETO_COPIES or more received the byte, and none as
                // `value` (a misread shared by every copy is a thing of a record seen two or three times)
                const kept = [entry.copies, entry.spareCopies, entry.intactCopies].filter((list) => list && list.length);
                const ruledOut = !kept.length ? null : (at, value) => {
                    let received = 0;
                    for (const list of kept) {
                        for (const [copyData, copyPresent] of list) {
                            if (copyPresent && !copyPresent[at]) continue;
                            if (copyData[at] === value) return false;
                            received++;
                        }
                    }
                    return received >= SHIFT_SWAP_VETO_COPIES;
                };
                // How many copies received `value` at `at`, and how many received the byte at all
                const heldBy = !kept.length ? null : (at, value) => {
                    let held = 0, received = 0;
                    for (const list of kept) {
                        for (const [copyData, copyPresent] of list) {
                            if (copyPresent && !copyPresent[at]) continue;
                            received++;
                            if (copyData[at] === value) held++;
                        }
                    }
                    return [held, received];
                };
                if (!record.copies_voted) record.data = repairByHeldSwap(repairByHighBitSwap(repairBySwappedBits(record.data, seenElsewhere, true), ruledOut), heldBy);
                else record.data = repairByHeldSwap(repairByHighBitSwap(repairBySwappedBits(repairBySelfTemplate(record.data), seenElsewhere), ruledOut), heldBy);
                record.data = repairByTwin(record, index);
                dropStrayPackets(record);
            });
            if (partners.size) {
                for (const record of built) {
                    if (record.copies_voted && record.data && record.data.length && isPresentation(record.type)) {
                        record.data = repairByConfusions(record.data, record.present, partners);
                    }
                }
            }
            settleWordsByVocabulary(built, readingsOf);
            settleCodeByStretches(built, readingsOf, partners);
            settleCloseBySiblings(built, readingsOf);
            repairFromSiblings(built);
            settleByLikelihood(built, readingsOf, votedOf);
            settleColorsReadAsPositions(built, readingsOf);
            settleControlsByOwnPattern(built, readingsOf);
            settleByTemplate(built, readingsOf, votedOf);
            settleSystematicMisreads(built);
            settleByCredibleCopies(built, entryOf);
            settleByWellReceivedTwin(built, entryOf);
            for (const record of built) if (record.data && isPresentation(record.type)) record.data = repairSpilledCode(repairMisreadShifts(record.data), record.present);
            settleCancelledPairs(built, entryOf);                  // (again, now that the code around is put right)
            repairFromSharedCode(built);
            repairBackgroundFill(built);
            for (const record of built) if (record.data && isPresentation(record.type)) record.data = repairColorSelects(record.data);
            return dropCopiesOfEditions(dropMisreadVersions(built));
        }
    }

    // ---------------------------------------------------------------------------
    // Salvage of groups whose synchronizing packet was lost (decode-orc PR #328, nabts_salvage.cpp)
    // ---------------------------------------------------------------------------

    /**
     * How a service writes NAPLPS, learned from its own records (naplps_dialect_model.cpp): which byte follows which,
     * in text and in PDI data separately, so a stretch can be scored as the one or the other.
     */
    class DialectModel {
        constructor() {
            this.textPairs = new Uint32Array(128 * 128);
            this.pdiPairs = new Uint32Array(128 * 128);
            this.textFirsts = new Float64Array(128);
            this.pdiFirsts = new Float64Array(128);
            this.records = 0;
        }

        learn(data, present, roles = readRoles(data)) {
            if (!data.length) return;
            this.records++;
            let stretch = 0, previous = -1;                       // 0 none, ROLE_TEXT or ROLE_PDI
            for (let i = 0; i < roles.length; i++) {
                const kind = roles[i] === ROLE_TEXT || roles[i] === ROLE_PDI ? roles[i] : 0;
                if (kind !== stretch) { previous = -1; stretch = kind; }
                const arrived = data[i] !== 0 && (!present || !present.length || present[i] !== 0);
                if (!kind || !arrived) { previous = -1; continue; }
                const byte = data[i] & 0x7F;
                if (previous >= 0) {
                    if (kind === ROLE_TEXT) { this.textPairs[previous * 128 + byte]++; this.textFirsts[previous]++; }
                    else { this.pdiPairs[previous * 128 + byte]++; this.pdiFirsts[previous]++; }
                }
                previous = byte;
            }
        }

        static score(pairs, firsts, bytes, from, count) {
            if (count < 2) return 0;
            let total = 0;
            for (let i = from + 1; i < from + count; i++) {
                const a = bytes[i - 1] & 0x7F, b = bytes[i] & 0x7F;
                total += Math.log((pairs[a * 128 + b] + 0.5) / (firsts[a] + 0.5 * 128));
            }
            return total / (count - 1);
        }

        textScore(bytes, from, count) { return DialectModel.score(this.textPairs, this.textFirsts, bytes, from, count); }

        pdiScore(bytes, from, count) { return DialectModel.score(this.pdiPairs, this.pdiFirsts, bytes, from, count); }
    }

    const SALVAGE_STRETCH = 6, SALVAGE_MAX_STRETCH_HITS = 32, SALVAGE_ALIGNMENTS_TRIED = 4, SALVAGE_CLEAR_MARGIN = 2.0;
    const SALVAGE_MIN_RUN_PACKETS = 3, SALVAGE_LONE_PAGE_USABLE = 90, SALVAGE_RESUME_SEARCH = 112;
    const SALVAGE_MIN_JUDGED = 40, SALVAGE_MIN_AGREE = 85, SALVAGE_MAX_RUNS = 65536, SALVAGE_MAX_BYTES = 32 << 20;
    const DIALECT_FLOOR_PERCENTILE = 10, DIALECT_FLOOR_MARGIN = 0.25, DIALECT_MIN_RECORDS = 8;
    const MAX_GROUP_BYTES = 1904, IDENTITY_LOST_BASE = 2 ** 40;

    const salvageUsable = (data, present, i) => (!present || !present.length || present[i] !== 0) && ODD_PARITY[data[i] & 0xFF] === 1;
    const usableStretch = (data, present, i) => {
        for (let k = 0; k < SALVAGE_STRETCH; k++) if (!salvageUsable(data, present, i + k)) return false;
        return true;
    };
    /** Six 7-bit bytes as one number (the channel keys an outer map). */
    const stretchKey = (data, i) => {
        let key = 0;
        for (let k = 0; k < SALVAGE_STRETCH; k++) key = key * 128 + (data[i + k] & 0x7F);
        return key;
    };
    const indexStretch = (index, channel, key, entry) => {
        if (!index.has(channel)) index.set(channel, new Map());
        const byKey = index.get(channel);
        let list = byKey.get(key);
        if (!list) byKey.set(key, list = []);
        list.push(entry[0], entry[1]);           // flat [target, position, target, position, …]
    };

    /** Where the index's stretches propose `run` sits: the most proposed placements first. */
    const salvageProposals = (index, run) => {
        const byKey = index.get(run.channel);
        if (!byKey || run.data.length < SALVAGE_STRETCH) return [];
        const votes = new Map(), n = run.data.length;
        // Usable bytes in a row ending at each position, so a stretch is tested once rather than byte by byte
        let streak = 0;
        for (let end = 0; end < n; end++) {
            streak = salvageUsable(run.data, run.present, end) ? streak + 1 : 0;
            if (streak < SALVAGE_STRETCH) continue;
            const i = end - SALVAGE_STRETCH + 1;
            const found = byKey.get(stretchKey(run.data, i));
            if (!found || found.length > 2 * SALVAGE_MAX_STRETCH_HITS) continue;
            for (let h = 0; h < found.length; h += 2) {
                // target and offset packed in one number (offset biased to stay positive), so placements sort by both
                const key = found[h] * 1048576 + (found[h + 1] - i + 524288);
                votes.set(key, (votes.get(key) || 0) + 1);
            }
        }
        const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
        const out = [];
        for (let k = 0; k < ranked.length && k < SALVAGE_ALIGNMENTS_TRIED; k++) {
            const key = ranked[k][0], target = Math.floor(key / 1048576);
            out.push({ target, offset: key - target * 1048576 - 524288 });
        }
        return out;
    };

    /** [judged, agreed] of `run` against data/present at `offset`, over bytes both hold passing parity. */
    const salvageAgreement = (run, data, present, offset) => {
        let judged = 0, agreed = 0;
        for (let i = 0; i < run.data.length; i++) {
            const at = offset + i;
            if (at < 0 || at >= data.length || !salvageUsable(run.data, run.present, i) || !salvageUsable(data, present, at)) continue;
            judged++;
            if ((run.data[i] & 0x7F) === (data[at] & 0x7F)) agreed++;
        }
        return [judged, agreed];
    };
    const salvagePasses = ([judged, agreed]) => judged >= SALVAGE_MIN_JUDGED && agreed * 100 >= judged * SALVAGE_MIN_AGREE;
    const salvagePercent = ([judged, agreed]) => (judged === 0 ? 0 : 100 * agreed / judged);

    /** A run set against its candidate placements: the best that passes, whether another is close, and all that pass. */
    const placeRun = (run, candidates, bytesOf) => {
        const out = { best: null, ambiguous: false, passing: [] };
        let bestAgreement = null, runnerUp = null;
        for (const candidate of candidates) {
            const [data, present] = bytesOf(candidate.target);
            const agreement = salvageAgreement(run, data, present, candidate.offset);
            if (!salvagePasses(agreement)) continue;
            out.passing.push(candidate);
            if (!out.best || salvagePercent(agreement) > salvagePercent(bestAgreement)) {
                if (out.best && out.best.target !== candidate.target) runnerUp = salvagePercent(bestAgreement);
                out.best = candidate;
                bestAgreement = agreement;
            } else if (candidate.target !== out.best.target) runnerUp = Math.max(runnerUp ?? 0, salvagePercent(agreement));
        }
        out.ambiguous = !!out.best && runnerUp !== null && salvagePercent(bestAgreement) - runnerUp < SALVAGE_CLEAR_MARGIN;
        return out;
    };

    /** Clusters found to be one page, each with where its frame sits in its root's (a union-find with offsets). */
    class ClusterUnion {
        constructor() { this.parent = []; this.shift = []; this.lo = []; this.hi = []; }
        add(lo, hi) { this.parent.push(this.parent.length); this.shift.push(0); this.lo.push(lo); this.hi.push(hi); }
        find(cluster) {
            let shift = 0, at = cluster;
            while (this.parent[at] !== at) { shift += this.shift[at]; at = this.parent[at]; }
            return [at, shift];
        }
        extend(cluster, lo, hi) {
            const [root, shift] = this.find(cluster);
            this.lo[root] = Math.min(this.lo[root], lo + shift);
            this.hi[root] = Math.max(this.hi[root], hi + shift);
        }
        join(a, b, delta, longest) {
            const [rootA, shiftA] = this.find(a), [rootB, shiftB] = this.find(b);
            if (rootA === rootB) return;
            const moved = delta + shiftA - shiftB;
            const lo = Math.min(this.lo[rootA], this.lo[rootB] + moved), hi = Math.max(this.hi[rootA], this.hi[rootB] + moved);
            if (hi - lo > longest) return;
            this.parent[rootB] = rootA;
            this.shift[rootB] = moved;
            this.lo[rootA] = lo;
            this.hi[rootA] = hi;
        }
    }

    /** The mean log-likelihood per byte pair the model gives data, read as a receiver reads it; -Infinity if none. */
    const dialectScore = (model, data, present) => {
        const roles = readRoles(data);
        const arrived = (i) => data[i] !== 0 && (!present || !present.length || present[i] !== 0);
        let total = 0, pairs = 0, i = 0;
        while (i < roles.length) {
            const role = roles[i];
            if ((role !== ROLE_TEXT && role !== ROLE_PDI) || !arrived(i)) { i++; continue; }
            let j = i;
            while (j < roles.length && roles[j] === role && arrived(j)) j++;
            const count = j - i;
            if (count >= 2) {
                const mean = role === ROLE_TEXT ? model.textScore(data, i, count) : model.pdiScore(data, i, count);
                total += mean * (count - 1);
                pairs += count - 1;
            }
            i = j;
        }
        return pairs === 0 ? -Infinity : total / pairs;
    };

    /**
     * The packets of groups whose synchronizing packet was lost (decode-orc PR #328). A run that is a copy of a
     * catalogued record fills that record's holes — never a byte the vote settled. Runs no record holds are grouped,
     * and a group of two or more, or one clean run, becomes a page of its own listed without its identity
     * ("LOST1" …), if its code reads like the service's own pages.
     */
    /**
     * The fills a run may make where the record agrees with it right beside the hole (JS-only, not in decode-orc):
     * a run that agrees with a record overall can still have lost a packet without a gap showing, so its bytes after
     * that point sit a block out. A run's bytes go into a hole only where the nearest bytes both hold agree on each
     * side the run reaches, and at least one side vouches for it.
     */
    const SALVAGE_EDGE_WITNESSES = 6, SALVAGE_EDGE_REACH = 48, SALVAGE_EDGE_MIN = 4;
    const SALVAGE_SPECK = 6;
    const salvageVouchedFills = (run, record, offset, fills) => {
        if (!fills.length) return fills;
        const present = record.present || [];
        const side = (from, step) => {
            let judged = 0, agreed = 0;
            for (let at = from, walked = 0; walked < SALVAGE_EDGE_REACH && judged < SALVAGE_EDGE_WITNESSES; at += step, walked++) {
                const i = at - offset;
                if (i < 0 || i >= run.data.length || at < 0 || at >= record.data.length) break;
                if (!salvageUsable(run.data, run.present, i) || !salvageUsable(record.data, present, at)) continue;
                judged++;
                if ((run.data[i] & 0x7F) === (record.data[at] & 0x7F)) agreed++;
            }
            return { judged, agreed };
        };
        const kept = [];
        for (let start = 0; start < fills.length;) {
            let end = start;
            while (end + 1 < fills.length && fills[end + 1] === fills[end] + 1) end++;
            // Widen to the whole hole, so the witnesses are bytes the record holds
            let first = offset + fills[start], last = offset + fills[end];
            while (first - 1 >= 0 && present[first - 1] === 0) first--;
            while (last + 1 < record.data.length && present[last + 1] === 0) last++;
            const sides = [side(first - 1, -1), side(last + 1, 1)];
            const ok = sides.every((s) => s.judged === 0 || s.agreed * 6 >= s.judged * 5)
                && sides.some((s) => s.judged >= SALVAGE_EDGE_MIN && s.agreed * 6 >= s.judged * 5);
            if (ok) for (let k = start; k <= end; k++) kept.push(fills[k]);
            start = end + 1;
        }
        return kept;
    };

    class Salvage {
        constructor() {
            this.runs = [];
            this.bytes = 0;
            this.stats = {
                runs_held: 0, runs_refused: 0, runs_matched: 0, bytes_filled: 0, records_filled: 0,
                runs_unmatched: 0, runs_in_pages: 0, pages_found: 0, pages_refused: 0
            };
        }

        add(loose) {
            if (loose.packets < SALVAGE_MIN_RUN_PACKETS || !loose.data.length) return;
            if (this.runs.length >= SALVAGE_MAX_RUNS || this.bytes + loose.data.length > SALVAGE_MAX_BYTES) { this.stats.runs_refused++; return; }
            const run = { channel: loose.channel, data: loose.data, present: [...loose.present], clock: loose.clock };
            if (loose.starts_sync) {
                // The group header that did not decode, and the record header after it (all Hamming 8/4, which passes
                // odd parity), are no presentation code
                let skip = GROUP_HEADER_SIZE;
                if (run.data.length > skip) {
                    const header = decodeRecordHeader(run.data.slice(skip));
                    if (header) skip += header.header_bytes;
                }
                skip = Math.min(skip, run.data.length);
                for (let i = 0; i < skip; i++) run.present[i] = 0;
            }
            this.bytes += run.data.length;
            this.runs.push(run);
        }

        /** Fill the records' holes from runs that are copies of them, and append the pages the rest make up. */
        apply(records) {
            const stats = this.stats;
            stats.runs_held = this.runs.length;
            if (!this.runs.length) return stats;
            const runs = this.runs;

            // Channels a record was named on as transmitted, and the record types there
            // Captions are not catalogued records in decode-orc (they go to a caption stream), so they neither name a
            // channel for salvage nor take its runs
            const isCaption = (record) => !!(record.flags && record.flags.caption) && isPresentation(record.type);
            const namedChannels = new Map();
            for (const record of records) {
                if (record.attested_n > 0 && !record.identity_lost && !isCaption(record)) {
                    if (!namedChannels.has(record.channel)) namedChannels.set(record.channel, new Map());
                    const types = namedChannels.get(record.channel);
                    types.set(record.type, (types.get(record.type) || 0) + 1);
                }
            }
            const presentOf = (record) => record.present || [];
            const recordIndex = new Map(), named = records.length;
            for (let r = 0; r < named; r++) {
                const record = records[r];
                if (!namedChannels.has(record.channel) || record.data.length < SALVAGE_STRETCH || isCaption(record)) continue;
                for (let p = 0; p + SALVAGE_STRETCH <= record.data.length; p++) {
                    if (usableStretch(record.data, presentOf(record), p)) indexStretch(recordIndex, record.channel, stretchKey(record.data, p), [r, p]);
                }
            }
            const recordBytes = (r) => [records[r].data, presentOf(records[r])];

            const readings = new Map(), revotes = new Map(), unmatched = [], taken = new Array(runs.length).fill(false);
            const fillFrom = (run, target, offset) => {
                const record = records[target], present = record.present;
                if (!present || !present.length) return;          // arrived whole: nothing to fill
                const fills = [];
                for (let i = 0; i < run.data.length; i++) {
                    const at = offset + i;
                    if (at < 0 || at >= record.data.length || !salvageUsable(run.data, run.present, i)) continue;
                    if (present[at] !== 0) continue;              // the vote settled this byte, and a run is one reading
                    // JS-only: a single reading never supplies a clear screen or CAN (a misread 0x4C read as 0x0C would
                    // clear the screen); the hole is left for the interpreter, which reads past it. Other controls -- the
                    // shifts, line ends and cursor moves pages are full of -- are filled as decode-orc fills them, or a
                    // hole holding one is never filled whole (CBS 1984-01-02, a tape missing one packet in eight from
                    // its groups: its pages came out stacked and scrambled where decode-orc's are clean)
                    const code = run.data[i] & 0x7F;
                    if (code === 0x0C || code === 0x18) continue;
                    fills.push(i);
                }
                // JS-only: where the record was voted from two copies that disagree, a run that agrees with one of
                // them is the third reading, and two of three settle the byte (CBS 1985-04-14's Broad Street ad: two
                // copies split on 278 bytes; its third copy's packets arrived with the group's start lost)
                // A byte every copy received with bad parity is put right from a run that received it whole
                {
                    for (let i = 0; i < run.data.length; i++) {
                        const at = offset + i;
                        if (at < 0 || at >= record.data.length || present[at] === 0 || !salvageUsable(run.data, run.present, i)) continue;
                        const value = run.data[i];
                        if (value === record.data[at]) continue;
                        const badParity = !ODD_PARITY[record.data[at] & 0xFF];
                        if (!badParity) {
                            if (!record.thin_copies) continue;
                            const readings = record.thin_copies.map(([copyData, copyPresent]) => (copyPresent && copyPresent.length && !copyPresent[at]) || !ODD_PARITY[copyData[at] & 0xFF] ? null : copyData[at]);
                            if (!readings.includes(value) || !readings.includes(record.data[at]) || readings[0] === readings[1]) continue;
                        }
                        const key = `${target},${at}`;
                        if (!revotes.has(key)) revotes.set(key, new Map());
                        revotes.get(key).set(value, (revotes.get(key).get(value) || 0) + 1);
                    }
                }
                for (const i of salvageVouchedFills(run, record, offset, fills)) {
                    const at = offset + i;
                    const key = `${target},${at}`;
                    if (!readings.has(key)) readings.set(key, new Map());
                    const values = readings.get(key);
                    values.set(run.data[i], (values.get(run.data[i]) || 0) + 256);
                }
            };
            runs.forEach((run, h) => {
                if (!namedChannels.has(run.channel)) return;
                const placed = placeRun(run, salvageProposals(recordIndex, run), recordBytes);
                if (!placed.passing.length) { unmatched.push(h); return; }
                taken[h] = true;
                stats.runs_matched++;
                if (placed.ambiguous) {
                    // JS-only: a run that ran on from the end of one page into the next, its group start lost, matches
                    // both. Where the two placements cover parts of the run that do not overlap, each part fills its
                    // own page (CBS 1984-01-02: page 034's missing packets came only in runs that began in 033's)
                    const other = placed.passing.find((candidate) => candidate.target !== placed.best.target);
                    if (!other) return;
                    const span = ({ target, offset }) => [Math.max(0, -offset), Math.min(run.data.length, records[target].data.length - offset)];
                    const [a, b] = [span(placed.best), span(other)];
                    if (a[0] >= a[1] || b[0] >= b[1] || (a[1] > b[0] && b[1] > a[0])) return;
                    for (const [candidate, [lo, hi]] of [[placed.best, a], [other, b]]) {
                        const part = { ...run, data: run.data.slice(lo, hi), present: run.present ? run.present.slice(lo, hi) : run.present };
                        fillFrom(part, candidate.target, candidate.offset + lo);
                    }
                    return;
                }
                fillFrom(run, placed.best.target, placed.best.offset);
            });
            // JS-only: a hole is filled only where the runs deliver all of it. A hole half filled leaves the code
            // mid-command either way, and a run with a gap of its own inside a hole may have lost a packet there too.
            // A byte or two the runs hold but failed parity on, between bytes they deliver, is no lost packet (a
            // packet is 26 bytes or more): the hole is filled around it and the byte left lost, as decode-orc leaves it
            // (CBS 1985-04-14's Broad Street ad: one copy, a noisy run for each of its three holes, none filled)
            const wholeHoles = new Set();
            for (const key of readings.keys()) {
                const [target, at] = key.split(',').map(Number);
                const present = records[target].present;
                if (at > 0 && present[at - 1] === 0) continue;      // not the first byte of its hole
                let end = at;
                while (end < present.length && present[end] === 0) end++;
                let covered = true, gap = 0;
                for (let k = at; k < end && covered; k++) {
                    if (readings.has(`${target},${k}`)) { gap = 0; continue; }
                    covered = ++gap <= SALVAGE_SPECK && k + 1 < end;
                }
                if (covered) for (let k = at; k < end; k++) if (readings.has(`${target},${k}`)) wholeHoles.add(`${target},${k}`);
            }
            for (const [key, values] of revotes) {
                const [target, at] = key.split(',').map(Number);
                const ranked = [...values].sort((a, b) => b[1] - a[1]);
                if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) continue;
                const record = records[target];
                if (!record.revoted) { record.data = [...record.data]; record.revoted = 0; }
                record.data[at] = ranked[0][0];
                record.revoted++;
                stats.bytes_revoted = (stats.bytes_revoted || 0) + 1;
            }
            const filledPerRecord = new Map();
            for (const [key, values] of readings) {
                if (!wholeHoles.has(key)) continue;
                const [target, at] = key.split(',').map(Number);
                let chosen = null, most = -1;
                for (const [value, weight] of [...values].sort((a, b) => a[0] - b[0])) if (weight > most) { chosen = value; most = weight; }
                const record = records[target];
                if (!filledPerRecord.has(target)) {
                    // Copy before writing: the record's bytes may be shared with the catalog's caches
                    record.data = [...record.data];
                    record.present = [...record.present];
                }
                record.data[at] = chosen;
                record.present[at] = 1;
                filledPerRecord.set(target, (filledPerRecord.get(target) || 0) + 1);
            }
            for (const [target, count] of filledPerRecord) {
                records[target].bytes_salvaged = (records[target].bytes_salvaged || 0) + count;
                stats.bytes_filled += count;
            }
            stats.records_filled = filledPerRecord.size;
            stats.runs_unmatched = unmatched.length;

            // The rest are pages none of the records holds: each run joins the cluster it agrees with best
            const clusters = [], clusterIndex = new Map(), pagesOf = new ClusterUnion();
            const takeInto = (cluster, id, h, run, offset) => {
                const start = Math.min(cluster.base, offset);
                const end = Math.max(cluster.base + cluster.consensus.length, offset + run.data.length);
                if (start < cluster.base) {
                    const grow = cluster.base - start;
                    cluster.consensus = new Array(grow).fill(0).concat(cluster.consensus);
                    cluster.known = new Array(grow).fill(0).concat(cluster.known);
                    cluster.base = start;
                }
                while (cluster.consensus.length < end - cluster.base) { cluster.consensus.push(0); cluster.known.push(0); }
                for (let i = 0; i < run.data.length; i++) {
                    const p = offset + i - cluster.base;
                    if (cluster.known[p] === 0 && salvageUsable(run.data, run.present, i)) { cluster.consensus[p] = run.data[i]; cluster.known[p] = 1; }
                }
                for (let i = 0; i + SALVAGE_STRETCH <= run.data.length; i++) {
                    const at = offset + i;
                    if (usableStretch(run.data, run.present, i) && !cluster.indexed.has(at)) {
                        cluster.indexed.add(at);
                        indexStretch(clusterIndex, run.channel, stretchKey(run.data, i), [id, at]);
                    }
                }
                cluster.members.push([h, offset]);
            };
            const clusterBytes = (c) => [clusters[c].consensus, clusters[c].known];
            for (const h of unmatched) {
                const run = runs[h];
                const candidates = salvageProposals(clusterIndex, run).map(({ target, offset }) => ({ target, offset: offset - clusters[target].base }));
                const placed = placeRun(run, candidates, clusterBytes);
                if (placed.best) {
                    const cluster = clusters[placed.best.target], start = placed.best.offset + cluster.base;
                    takeInto(cluster, placed.best.target, h, run, start);
                    pagesOf.extend(placed.best.target, start, start + run.data.length);
                    for (const other of placed.passing) {
                        if (other.target === placed.best.target) continue;
                        const otherStart = other.offset + clusters[other.target].base;
                        pagesOf.join(placed.best.target, other.target, start - otherStart, MAX_GROUP_BYTES);
                    }
                    continue;
                }
                if (clusters.length >= SALVAGE_MAX_RUNS) continue;
                const id = clusters.length;
                clusters.push({ channel: run.channel, base: 0, consensus: [], known: [], members: [], indexed: new Set() });
                pagesOf.add(0, run.data.length);
                takeInto(clusters[id], id, h, run, 0);
            }
            const byRoot = new Map();
            clusters.forEach((cluster, c) => {
                const [root, shift] = pagesOf.find(c);
                if (!byRoot.has(root)) byRoot.set(root, { channel: cluster.channel, members: [] });
                const page = byRoot.get(root);
                for (const [h, offset] of cluster.members) page.members.push([h, offset + shift]);
            });

            // How each channel writes NAPLPS, from its named records, and the floor a page none of them holds must reach
            const dialects = new Map(), floors = new Map(), recordRoles = new Map();
            if (byRoot.size) {
                for (let r = 0; r < named; r++) {
                    const record = records[r];
                    if (!namedChannels.has(record.channel) || !isPresentation(record.type) || isCaption(record)) continue;
                    if (!dialects.has(record.channel)) dialects.set(record.channel, new DialectModel());
                    const roles = readRoles(record.data);
                    recordRoles.set(r, roles);
                    dialects.get(record.channel).learn(record.data, presentOf(record), roles);
                }
                for (const [channel, model] of dialects) {
                    const scores = [];
                    for (let r = 0; r < named; r++) {
                        const record = records[r];
                        if (record.channel !== channel || !isPresentation(record.type) || isCaption(record)) continue;
                        const score = dialectScore(model, record.data, presentOf(record));
                        if (Number.isFinite(score)) scores.push(score);
                    }
                    if (scores.length < DIALECT_MIN_RECORDS) continue;
                    scores.sort((a, b) => a - b);
                    floors.set(channel, scores[Math.floor(scores.length * DIALECT_FLOOR_PERCENTILE / 100)] - DIALECT_FLOOR_MARGIN);
                }
            }

            const nextNumber = new Map(), pages = [];
            for (const page of byRoot.values()) {
                const first = runs[page.members[0][0]];
                if (page.members.length < 2 && Salvage.usablePercent(first) < SALVAGE_LONE_PAGE_USABLE) continue;
                let spanStart = Infinity, spanEnd = -Infinity, firstClock = Infinity, lastClock = 0;
                for (const [h, offset] of page.members) {
                    spanStart = Math.min(spanStart, offset);
                    spanEnd = Math.max(spanEnd, offset + runs[h].data.length);
                }
                const span = spanEnd - spanStart, copies = [];
                for (const [h, offset] of page.members) {
                    const run = runs[h], data = new Array(span).fill(0), present = new Array(span).fill(0), at = offset - spanStart;
                    for (let i = 0; i < run.data.length; i++) { data[at + i] = run.data[i]; present[at + i] = run.present[i]; }
                    copies.push([data, present]);
                    firstClock = Math.min(firstClock, run.clock);
                    lastClock = Math.max(lastClock, run.clock);
                }
                const [votedData, votedPresent] = voteRecord(copies);
                let start = votedData.findIndex((_, i) => votedPresent[i] !== 0);
                if (start < 0) continue;
                // The record's head went with its synchronizing packet, and with it the shift that set the bytes in
                // their set: where the first shift the page holds is SI, what comes before it is PDI code, and the
                // page starts with the SO it must have followed (supplied, and marked as not received)
                let resumesInPdi = false, firstShift = start, shiftFound = false;
                for (let i = start; i < votedData.length && i < start + SALVAGE_RESUME_SEARCH; i++) {
                    if (votedPresent[i] === 0 || !ODD_PARITY[votedData[i] & 0xFF]) continue;
                    const code = votedData[i] & 0x7F;
                    if (code === 0x0E || code === 0x0F) { firstShift = i; shiftFound = true; resumesInPdi = code === 0x0F; break; }
                }
                const dialect = dialects.get(page.channel), dialectKnown = !!dialect && dialect.records >= DIALECT_MIN_RECORDS;
                if (!resumesInPdi && dialectKnown) {
                    const end = shiftFound ? firstShift : Math.min(votedData.length, start + SALVAGE_RESUME_SEARCH);
                    if (end > start + 1) resumesInPdi = dialect.pdiScore(votedData, start, end - start) > dialect.textScore(votedData, start, end - start);
                }
                const number = (nextNumber.get(page.channel) || 0) + 1;
                const types = namedChannels.get(page.channel);
                let type = 0, most = -1;
                for (const [candidate, count] of [...types].sort((a, b) => a[0] - b[0])) if (count > most) { type = candidate; most = count; }
                const data = new Array(MAX_BLOCK).fill(0), present = new Array(MAX_BLOCK).fill(0);
                if (resumesInPdi) { data.push(0x0E); present.push(0); }
                for (let i = start; i < votedData.length; i++) { data.push(votedData[i]); present.push(votedPresent[i]); }
                if (dialectKnown && floors.has(page.channel) && !(dialectScore(dialect, data, present) >= floors.get(page.channel))) {
                    stats.pages_refused++;
                    continue;
                }
                nextNumber.set(page.channel, number);
                stats.runs_in_pages += page.members.length;
                for (const [h] of page.members) taken[h] = true;
                pages.push({
                    channel: page.channel, address: IDENTITY_LOST_BASE + number, addr_text: `LOST${number}`, long_form: true,
                    version: 0, content: 0, edition: 1, editions: 1, type, records: 1, complete: false, more_address: null,
                    flags: Object.fromEntries(FLAGS_VOTED.map((name) => [name, false])),
                    data, present, first: firstClock, last: lastClock, seen: page.members.length, intact_n: 0, attested_n: 0,
                    header_attested_n: 0, copies_voted: page.members.length, unconfirmed: false, identity_lost: true,
                    bytes_salvaged: votedData.length - start, purpose: ''
                });
            }
            pages.sort((a, b) => a.channel - b.channel);
            stats.pages_found = pages.length;
            for (const page of pages) records.push(page);
            this.unplaced = runs.filter((_, h) => !taken[h]);
            this.runs = [];
            this.bytes = 0;
            return stats;
        }

        static usablePercent(run) {
            let count = 0, arrived = 0;
            for (let i = 0; i < run.data.length; i++) {
                if (run.present[i] === 0) continue;
                arrived++;
                if (ODD_PARITY[run.data[i] & 0xFF]) count++;
            }
            return arrived === 0 ? 0 : Math.floor(count * 100 / arrived);
        }
    }

    // * * * NAPLPS color * * *
    const makeColor = (green, red, blue, transparent) => green | (red << 3) | (blue << 6) | (transparent ? 512 : 0);
    const BLACK = 0, WHITE = makeColor(7, 7, 7, false), TRANSPARENT = makeColor(0, 0, 0, true);

    /** A fully saturated hue at `angle` degrees, as the default color map defines it. */
    const hueColor = (angle) => {
        const primaries = [[240.0, 0], [120.0, 1], [0.0, 2]];   // green, red, blue
        const angularDistance = (a, b) => { const d = Math.abs(a - b); return d > 180 ? 360 - d : d; };
        const byDistance = primaries.map(([primaryAngle, gun]) => [angularDistance(angle, primaryAngle), gun])
            .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
        const guns = [0, 0, 0];
        guns[byDistance[0][1]] = 7;
        guns[byDistance[2][1]] = 0;
        guns[byDistance[1][1]] = Math.floor(byDistance[0][0] / 60.0 * 7 + 0.5);
        return makeColor(guns[0], guns[1], guns[2], false);
    };
    const DEFAULT_MAP = [
        ...Array.from({ length: 8 }, (_, level) => makeColor(level, level, level, false)),   // greys
        ...Array.from({ length: 8 }, (_, step) => hueColor(360.0 * step / 8))                // hues
    ];

    class ColorState {
        constructor() { this.reset(); }

        reset() {
            this.mode = 0;               // 0 direct color, 1 color map, 2 color map with background
            this.direct = WHITE;
            this.draw_addr = 0;
            this.bg_addr = 0;
            this.resetMap();
        }

        resetMap() {
            this.map = [...DEFAULT_MAP];
            this.used = new Array(16).fill(false);
        }

        resetDrawingToWhite() { this.mode = 0; this.direct = WHITE; }

        selectMapped(address) {
            this.mode = 1;
            this.draw_addr = pythonMod(address, 16);
            this.used[this.draw_addr] = true;
        }

        selectMappedWithBackground(drawAddress, backgroundAddress) {
            this.mode = 2;
            drawAddress = pythonMod(drawAddress, 16);
            backgroundAddress = pythonMod(backgroundAddress, 16);
            if (drawAddress !== backgroundAddress) { this.draw_addr = drawAddress; this.used[drawAddress] = true; }
            this.bg_addr = backgroundAddress;
            this.used[backgroundAddress] = true;
        }

        resetToMapped(selectWhite) {
            this.resetMap();
            this.mode = 1;
            if (selectWhite && this.map.includes(WHITE)) this.draw_addr = this.map.indexOf(WHITE);
        }

        setColor(color) {
            if (this.mode !== 0) { this.map[this.draw_addr] = color; this.used[this.draw_addr] = true; return; }
            this.direct = color;
            const existing = this.map.indexOf(color);
            if (existing >= 0) { this.draw_addr = existing; return; }
            for (let address = 0; address < 16; address++) {
                if (this.used[address] || this.map[address] === BLACK || this.map[address] === WHITE) continue;
                this.map[address] = color;
                this.used[address] = true;
                this.draw_addr = address;
                return;
            }
        }

        write(address, color) {
            this.map[pythonMod(address, 16)] = color;
            this.used[pythonMod(address, 16)] = true;
        }

        setTransparent() {
            if (this.mode === 0) this.direct = TRANSPARENT; else this.map[this.draw_addr] = TRANSPARENT;
        }

        drawing() { return this.mode === 0 ? this.direct : this.map[this.draw_addr]; }

        background() { return this.mode === 2 ? this.map[this.bg_addr] : BLACK; }
    }

    /** Next color-map address in NAPLPS bit-reversed order (null when exhausted). */
    const nextMapAddress = (address) => {
        for (let bit = 3; bit >= 0; bit--) {
            const mask = 1 << bit;
            if (!(address & mask)) {
                address |= mask;
                for (let higher = 3; higher > bit; higher--) address &= ~(1 << higher);
                return address;
            }
        }
        return null;
    };
    const mapAddressFromOperand = (value, byteCount) => {
        const bits = Math.max(1, byteCount) * 6;
        return bits <= 4 ? value << (4 - bits) : value >> (bits - 4);
    };

    // * * * NAPLPS PDI operands (§5.3.1) * * *
    /** A two's-complement fraction of `bitCount` bits, in [-1, 1). */
    const signedFraction = (bits, bitCount) => {
        if (bitCount <= 0) return 0.0;
        const negative = (bits >> (bitCount - 1)) & 1, magnitude = bits & ((1 << (bitCount - 1)) - 1);
        const value = bitCount > 1 ? magnitude / (1 << (bitCount - 1)) : 0.0;
        return negative ? value - 1.0 : value;
    };
    const clampToScreen = ([x, y]) => {
        if (!(x >= 0.0 && x < 1.0)) x = Math.min(Math.max(x, 0.0), 0.9999999);
        if (!(y >= 0.0 && y < 1.0)) y = Math.min(Math.max(y, 0.0), 0.9999999);
        return [x, y];
    };

    class OperandReader {
        /** format = [single-value bytes, multi-value bytes, 3-D coordinates?] (set by DOMAIN) */
        constructor(bytes, format) { this.bytes = bytes; this.position = 0; this.format = format; this.truncated = false; }

        empty() { return this.position >= this.bytes.length; }

        remaining() { return this.bytes.length - this.position; }

        _next() {
            if (this.position >= this.bytes.length) { this.truncated = true; return 0; }
            return this.bytes[this.position++] & 0x3F;
        }

        fixed() { this.truncated = false; return this._next(); }

        single() {
            this.truncated = false;
            let value = 0;
            for (let i = 0; i < this.format[0]; i++) value = (value << 6) | this._next();
            return value;
        }

        coord() {
            this.truncated = false;
            const components = this.format[2] ? 3 : 2;
            const bitsPerByte = Math.floor(6 / components), mask = (1 << bitsPerByte) - 1;
            const xShift = 6 - bitsPerByte, yShift = 6 - 2 * bitsPerByte;
            let xBits = 0, yBits = 0, bitCount = 0;
            for (let i = 0; i < this.format[1]; i++) {
                const byte = this._next();
                xBits = (xBits << bitsPerByte) | ((byte >> xShift) & mask);
                yBits = (yBits << bitsPerByte) | ((byte >> yShift) & mask);
                bitCount += bitsPerByte;
            }
            return [signedFraction(xBits, bitCount), signedFraction(yBits, bitCount)];
        }

        color() {
            this.truncated = false;
            const byteCount = Math.max(1, Math.min(this.format[1], this.remaining()));
            let green = 0, red = 0, blue = 0, bitsPerGun = 0;
            for (let i = 0; i < byteCount; i++) {
                const byte = this._next();
                for (let triple = 1; triple >= 0; triple--) {
                    const base = triple * 3;
                    green = (green << 1) | ((byte >> (base + 2)) & 1);
                    red = (red << 1) | ((byte >> (base + 1)) & 1);
                    blue = (blue << 1) | ((byte >> base) & 1);
                    bitsPerGun++;
                }
            }
            const toThreeBits = (value) => {
                if (bitsPerGun >= 3) return value >> (bitsPerGun - 3);
                const max = (1 << bitsPerGun) - 1;
                return max ? Math.floor((value * 7 + Math.floor(max / 2)) / max) : 0;
            };
            return makeColor(toThreeBits(green), toThreeBits(red), toThreeBits(blue), false);
        }
    }

    // * * * NAPLPS primitives and interpreter * * *
    /** One drawing primitive (point, line, arc, rect, poly, incr or char) with its attributes. */
    class Primitive {
        constructor(kind) {
            this.kind = kind;
            this.points = [];
            this.origin = [0.0, 0.0];
            this.size = [0.0, 0.0];
            this.filled = false;
            this.highlighted = false;
            this.pel = [0.0, 0.0];
            this.line_tex = 0;
            this.pattern = 0;
            this.mask_size = [0.0, 0.0];
            this.mode = 0;
            this.color = WHITE;
            this.background = BLACK;
            this.caddr = -1;          // color-map address of the drawing color (-1 = direct color)
            this.baddr = -1;          // color-map address of the background (-1 = none)
            this.blinking = false;
            this.blink_to = BLACK;
            this.blink_addr = -1;
            this.incr = null;
            this.char = 0;
            this.rep = 'P';           // character set: P primary, S supplementary, M mosaic, D DRCS
            this.rotation = 0;
            this.path = 0;
            this.reverse = false;
            this.underlined = false;
            this.t = 0.0;             // time it appears on screen (s)
            this.daddr = 0;           // drawing address, for blinking of direct colors
        }
    }

    const FIELD_NORMAL = [1.0 / 40.0, 5.0 / 128.0];   // 40 × 20 character cells

    class TextState {
        constructor() { this.reset(); }

        reset() {
            this.rotation = 0; this.path = 0; this.ics = 0; this.irs = 0; this.move = 0;
            this.field = FIELD_NORMAL; this.reverse = false; this.underlined = false;
            this.scroll = false;      // SCROLL ON (§6.2.7.13) / OFF (§6.2.7.14)
            this.wordWrap = false;    // WORD WRAP ON (§6.2.7.11) / OFF (§6.2.7.12)
        }
    }

    // Plain data (no methods) so they survive structured cloning out of the Web Worker.
    class DrcsCharacter {
        constructor(code, width, height) {
            this.code = code; this.w = width; this.h = height; this.el = new Array(width * height).fill(false);
        }
    }
    class FillMask {
        constructor(width = 0, height = 0) { this.w = width; this.h = height; this.el = new Array(width * height).fill(false); }
    }

    const ESC = 0x1B, NSR = 0x1F, CAN = 0x18, APS = 0x1C;
    const TRANSPARENT_C0 = new Set([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x10, 0x11, 0x12, 0x13,
        0x14, 0x15, 0x16, 0x17]);
    // Nominal receiver drawing speed (seconds per primitive; the standard does not set one) and
    // C1 BLINK START timing in tenths of a second (§6.2.8.1: "implementation-dependent").
    const BLINK_C1 = [5, 5, 0];
    const SET_PRIMARY = 0, SET_SUPPLEMENTARY = 1, SET_PDI = 2, SET_MOSAIC = 3, SET_MACRO = 4, SET_DRCS = 5, SET_NULL = 6;
    const STORAGE_LIMIT = 3072, MAX_MACRO_DEPTH = 8;
    const FIRST_LINKED_MACRO = 0x20, LINKED_KEY_COUNT = 10;     // macros 2/0 to 2/9, the digit keys
    const DEFINITION_C1 = new Set([0x40, 0x41, 0x42, 0x43, 0x44, 0x45]);
    const DESIGNATION_SLOTS = {
        0x28: [0, false], 0x29: [1, true], 0x2A: [2, true], 0x2B: [3, true],
        0x2D: [1, true], 0x2E: [2, true], 0x2F: [3, true]
    };
    const DESIGNATION_SETS = {
        0x42: [SET_PRIMARY, false], 0x7C: [SET_SUPPLEMENTARY, false], 0x57: [SET_PDI, true],
        0x7D: [SET_MOSAIC, true], 0x7A: [SET_MACRO, true], 0x7B: [SET_DRCS, true]
    };

    /** bytes[position] is the byte after ESC. Returns [kind, length including ESC, slot, set or code]. */
    const parseEscape = (bytes, position) => {
        let i = position;
        const intermediates = [];
        while (i < bytes.length && bytes[i] >= 0x20 && bytes[i] <= 0x2F) { intermediates.push(bytes[i]); i++; }
        if (i >= bytes.length) return ['trunc', 1 + i - position, 0, 0];
        const final = bytes[i];
        if (!(final >= 0x30 && final <= 0x7E)) return ['bad', 1 + i - position, 0, 0];
        const length = 1 + i - position + 1;
        if (!intermediates.length) {
            if (final === 0x6E) return ['shift', length, 2, 0];
            if (final === 0x6F) return ['shift', length, 3, 0];
            if (final >= 0x40 && final <= 0x5F) return ['c1', length, 0, final];
            return ['unsup', length, 0, 0];
        }
        if (intermediates.length > 1 || intermediates[0] === 0x21 || intermediates[0] === 0x22) return ['unsup', length, 0, 0];
        const slot = DESIGNATION_SLOTS[intermediates[0]];
        if (!slot) return ['unsup', length, 0, 0];
        const [set, needs96] = DESIGNATION_SETS[final] || [SET_NULL, false];
        const [slotNumber, allows96] = slot;
        if (set === SET_NULL || (needs96 && !allows96)) return ['desig', length, slotNumber, SET_NULL];
        return ['desig', length, slotNumber, set];
    };
    const isNonSpacingAccent = (code) => code >= 0x40 && code <= 0x4F;

    const SPACING_FACTORS = [1.0, 1.25, 1.5, 1.0], ROW_SPACING_FACTORS = [1.0, 1.25, 1.5, 2.0];
    const PATH_DIRECTIONS = [[1.0, 0.0], [-1.0, 0.0], [0.0, 1.0], [0.0, -1.0]];

    // An area as [left, right, bottom, top]; a character field's extent from its origin as [x0, x1, y0, y1], by
    // rotation (decode-orc PR #328)
    const UNIT_SCREEN_AREA = [0.0, 1.0, 0.0, 1.0], FIELD_EDGE_TOLERANCE = 1e-9;
    const fieldExtent = (text) => {
        const width = Math.abs(text.field[0]), height = Math.abs(text.field[1]);
        return [[0, width, 0, height], [-height, 0, 0, width], [-width, 0, -height, 0], [0, height, -width, 0]][text.rotation & 3];
    };
    /** Whether a move to `next` in the direction (stepX, stepY) keeps the field inside `area` along that axis. */
    const moveFits = ([left, right, bottom, top], [x, y], [x0, x1, y0, y1], stepX, stepY) => {
        const fitsX = x + x0 >= left - FIELD_EDGE_TOLERANCE && x + x1 <= right + FIELD_EDGE_TOLERANCE;
        const fitsY = y + y0 >= bottom - FIELD_EDGE_TOLERANCE && y + y1 <= top + FIELD_EDGE_TOLERANCE;
        return (stepX === 0 || fitsX) && (stepY === 0 || fitsY);
    };
    /** `at` moved along (dx, dy), one of them zero, to put the field against that edge of `area`. */
    const againstEdge = ([x, y], [left, right, bottom, top], [x0, x1, y0, y1], dx, dy) => [
        dx < 0 ? left - x0 : dx > 0 ? right - x1 : x,
        dy < 0 ? bottom - y0 : dy > 0 ? top - y1 : y];

    // Proportional spacing (inter-character spacing code 3) as T.101 Annex D's Addendum, clause 11, has it
    // (decode-orc PR #328). Width classes 0 (narrowest) to 9 (full width), by row 0-15 and column 2-7 of the
    // primary (Table 1/T.101) and supplementary (Table 2/T.101) sets; 7/15 is not a character.
    const PRIMARY_WIDTH_CLASS = [
        [9, 5, 9, 5, 1, 5], [0, 1, 5, 6, 5, 5], [4, 5, 5, 5, 5, 5], [6, 5, 5, 5, 5, 5], [9, 5, 5, 9, 5, 2], [9, 5, 5, 5, 5, 5],
        [9, 5, 5, 9, 5, 9], [0, 5, 8, 9, 5, 9], [1, 5, 5, 9, 5, 9], [1, 5, 2, 9, 0, 5], [9, 0, 5, 9, 4, 5], [9, 3, 5, 4, 5, 5],
        [3, 5, 5, 9, 0, 0], [5, 8, 9, 4, 9, 5], [0, 5, 5, 2, 5, 9], [9, 8, 9, 9, 5, -1]];
    const SUPPLEMENTARY_WIDTH_CLASS = [
        [9, 4, 9, 5, 6, 9], [0, 9, 2, 1, 9, 9], [9, 4, 2, 9, 6, 6], [5, 4, 2, 9, 5, 5], [9, 7, 9, 9, 9, 6], [9, 6, 5, 6, 9, 0],
        [9, 9, 5, 9, 9, 4], [6, 0, 0, 9, 5, 4], [9, 9, 4, 9, 9, 7], [1, 1, 9, 9, 9, 9], [6, 6, 1, 9, 9, 9], [8, 8, 7, 9, 5, 6],
        [9, 9, 9, 9, 5, 4], [7, 9, 4, 9, 9, 2], [9, 9, 8, 9, 6, 5], [7, 8, 2, 9, 9, -1]];
    const FULL_WIDTH_CLASS = 9;
    // Clause 11.5: spacing units by font size 6-11 and width class, for fields narrower than 12/256 (two entries the
    // printed table gives as 0 are 10, as in CSA T500); clause 11.6: units taken off by class for wider fields
    const SMALL_FONT_UNITS = [
        [2, 3, 4, 3, 4, 5, 6, 4, 5, 6], [3, 4, 5, 4, 5, 6, 7, 5, 6, 7], [2, 3, 4, 4, 5, 6, 7, 6, 7, 8],
        [3, 4, 5, 5, 6, 7, 8, 7, 8, 9], [4, 5, 6, 6, 7, 8, 9, 8, 9, 10], [3, 4, 6, 6, 7, 8, 10, 8, 10, 11]];
    const LARGE_FONT_UNITS = [6, 5, 4, 4, 3, 2, 1, 2, 1, 0];

    const widthClass = (code, supplementary) => {
        if (code < 0x20 || code > 0x7F) return FULL_WIDTH_CLASS;
        const found = (supplementary ? SUPPLEMENTARY_WIDTH_CLASS : PRIMARY_WIDTH_CLASS)[code & 0x0F][(code >> 4) - 2];
        return found < 0 ? FULL_WIDTH_CLASS : found;
    };

    /** How far a character of `widthClass` moves the cursor in a field `fieldWidth` wide (clauses 11.2 to 11.6). */
    const proportionalDisplacement = (cls, fieldWidth) => {
        const column = Math.min(Math.max(cls, 0), FULL_WIDTH_CLASS);
        const units = Math.abs(fieldWidth) * 256;
        if (!(units > 0)) return 0;
        if (units < 12) {
            let scale = 1;
            while (units / scale < 6 && scale > 1 / 1024) scale /= 2;
            const size = Math.min(Math.max(Math.floor(units / scale + 1e-9), 6), 11);
            return SMALL_FONT_UNITS[size - 6][column] * scale / 256;
        }
        const n = Math.floor(units + 1e-9);
        const scaleFactor = ((Math.trunc((11 * n - 13) / 13)) | 1) - 1;
        const reduction = Math.floor((2 * LARGE_FONT_UNITS[column] * scaleFactor + 6) / 12);
        return (n - reduction) / 256;
    };

    /**
     * Whether text is spaced proportionally: spacing code 3 with the path running the way the character reads, as
     * both receivers of the day applied it (decode-orc PR #328).
     */
    const spacedProportionally = (text) => (text.ics & 3) === 3
        && ((text.rotation === 0 && text.path === 0) || (text.rotation === 1 && text.path === 2)
            || (text.rotation === 2 && text.path === 1) || (text.rotation === 3 && text.path === 3));

    // ---------------------------------------------------------------------------
    // Receiver pace (decode-orc PR #328, naplps_receiver_pace.cpp): how long a receiver of the day took over each part
    // of a page, measured by running each firmware over blocks of identical commands. Times in microseconds.
    // ---------------------------------------------------------------------------
    const PACE_TABLES = {
        // Norpak TTX 650 (1.79 MHz): fills and clears sweep up the screen from the bottom row
        ttx650: {
            faceChoice: 'columnsAndRows', character: 3400, largerCharacter: 4000, space: 1550, characterWithBackground: 6500,
            scaledCharacter: 10000, scaledCharacterRow: 400, scaledCharacterPixel: 0, scaledCharacterPixelCap: 0,
            scaledSpace: 2000, scaledSpacePixel: 0,
            point: 300, line: 3000, lineHorizontalPixel: 3.3, lineVerticalPixel: 290, lineSlopingPixel: 300,
            rectOutline: 6500, rectOutlineHorizontalPixel: 3.0, rectOutlineVerticalPixel: 290,
            rectFill: 3500, rectFillRow: 320, rectFillPixel: 2.8,
            polyOutlineVertex: 2800, polyOutlineHorizontalPixel: 3.0, polyOutlineVerticalPixel: 290, polyOutlineSlopingPixel: 300,
            polyFillVertex: 4100, polyFillRow: 600, polyFillPixel: 3.0,
            arcOutline: 9200, arcFilled: 12000, arcLengthPixel: 1410, arcFillRow: 500, arcFillPixel: 1.0,
            incrementalPoints: 3000, incrementalPel: 50, scroll: 50000,
            clear: 169000, macro: 1000, definitionByte: 200,
            reset: 2200, domain: 3200, text: 10800, texture: 1000, pointSet: 3600, field: 5900, setColor: 3100, wait: 2000,
            selectColor: 1100, blink: 2800, drawingCommand: 3500,
            shift: 300, cursorMove: 900, aps: 1000, nsr: 9800, otherC0: 500,
            sizeControl: 9500, blinkControl: 1800, otherC1: 1000, sweep: 'up'
        },
        // Panasonic TU-2000x (6809 at 1.5 MHz): fills and clears sweep down the screen from the top row
        tu2000x: {
            faceChoice: 'rowsAlone', character: 4700, largerCharacter: 4500, space: 3500, characterWithBackground: 5500,
            scaledCharacter: 4600, scaledCharacterRow: 0, scaledCharacterPixel: 80, scaledCharacterPixelCap: 9600,
            scaledSpace: 3500, scaledSpacePixel: 4.0,
            point: 100, line: 1600, lineHorizontalPixel: 180, lineVerticalPixel: 180, lineSlopingPixel: 650,
            rectOutline: 1700, rectOutlineHorizontalPixel: 180, rectOutlineVerticalPixel: 180,
            rectFill: 3700, rectFillRow: 770, rectFillPixel: 2.0,
            polyOutlineVertex: 3500, polyOutlineHorizontalPixel: 180, polyOutlineVerticalPixel: 180, polyOutlineSlopingPixel: 650,
            polyFillVertex: 10000, polyFillRow: 1000, polyFillPixel: 8.0,
            arcOutline: 5300, arcFilled: 7600, arcLengthPixel: 790, arcFillRow: 350, arcFillPixel: 0.5,
            incrementalPoints: 3000, incrementalPel: 50, scroll: 50000,
            clear: 70000, macro: 1000, definitionByte: 200,
            reset: 2600, domain: 2500, text: 3900, texture: 1400, pointSet: 2300, field: 3100, setColor: 8400, wait: 2000,
            selectColor: 1100, blink: 8500, drawingCommand: 2300,
            shift: 360, cursorMove: 600, aps: 1000, nsr: 3700, otherC0: 500,
            sizeControl: 2100, blinkControl: 8400, otherC1: 1000, sweep: 'down'
        }
    };
    const PACE_PIXELS_PER_UNIT = 256, PACE_TALLEST_CELL = 200;
    /** The viewer's original nominal drawing speed (seconds per figure; filled figures twice as long): pace 'classic'. */
    const CLASSIC_DRAW_COST = { char: 0.004, point: 0.004, line: 0.012, arc: 0.02, rect: 0.02, poly: 0.02, incr: 0.05 };

    const paceOutlineLengths = (points, closed) => {
        const lengths = { horizontal: 0, vertical: 0, sloping: 0 }, count = points.length;
        if (count < 2) return lengths;
        const edges = closed ? count : count - 1;
        for (let i = 0; i < edges; i++) {
            const from = points[i], to = points[(i + 1) % count];
            const dx = Math.abs(to[0] - from[0]) * PACE_PIXELS_PER_UNIT, dy = Math.abs(to[1] - from[1]) * PACE_PIXELS_PER_UNIT;
            if (dy < 0.5) lengths.horizontal += dx;
            else if (dx < 0.5) lengths.vertical += dy;
            else lengths.sloping += Math.max(dx, dy);
        }
        return lengths;
    };
    const paceSteppedLength = (points, closed) => {
        let length = 0;
        for (let i = 0; i + 1 < points.length; i++) {
            length += Math.max(Math.abs(points[i + 1][0] - points[i][0]), Math.abs(points[i + 1][1] - points[i][1]));
        }
        if (closed && points.length > 2) {
            const first = points[0], last = points[points.length - 1];
            length += Math.max(Math.abs(first[0] - last[0]), Math.abs(first[1] - last[1]));
        }
        return length * PACE_PIXELS_PER_UNIT;
    };
    const paceRowsSpanned = (points) => {
        if (!points.length) return 0;
        let low = Infinity, high = -Infinity;
        for (const [, y] of points) { low = Math.min(low, y); high = Math.max(high, y); }
        return Math.max(Math.min(high, DISPLAY_HEIGHT) - Math.max(low, 0), 0) * PACE_PIXELS_PER_UNIT;
    };
    const paceOnScreenPixels = (origin, size) => {
        const overlap = (from, extent, limit) => Math.max(Math.min(Math.max(from, from + extent), limit) - Math.max(Math.min(from, from + extent), 0), 0);
        return overlap(origin[0], size[0], 1) * overlap(origin[1], size[1], DISPLAY_HEIGHT) * PACE_PIXELS_PER_UNIT * PACE_PIXELS_PER_UNIT;
    };
    const paceEnclosedPixels = (points) => {
        let twice = 0;
        for (let i = 0; i < points.length; i++) {
            const a = points[i], b = points[(i + 1) % points.length];
            twice += a[0] * b[1] - b[0] * a[1];
        }
        return Math.min(Math.abs(twice) / 2, 1) * PACE_PIXELS_PER_UNIT * PACE_PIXELS_PER_UNIT;
    };

    /** The face the receiver drew a field in, and whether it scaled it (rather than copying it from the ROM). */
    const paceFaceAtField = (table, columns, rows) => {
        if (table.faceChoice === 'columnsAndRows') {
            const face = chooseFace(256, columns, rows);
            return { face, scaled: columns >= 2 * face[1] || rows >= 2 * face[2] };
        }
        const normal = FONT.FACES[0], larger = FONT.FACES.find((face) => face[5]);
        let face = normal;
        if (larger && larger[1] <= columns && larger[2] <= rows) {
            const normalFits = normal[1] <= columns && normal[2] <= rows;
            if (!normalFits || rows % larger[2] <= rows % normal[2]) face = larger;
        }
        return { face, scaled: columns >= 2 * face[1] };
    };

    const paceCharacter = (table, prim) => {
        const width = Math.abs(prim.size[0]) * PACE_PIXELS_PER_UNIT, height = Math.abs(prim.size[1]) * PACE_PIXELS_PER_UNIT;
        const withBackground = prim.mode === 2;
        const space = prim.char === 0x20 && prim.rep === 'P' && !withBackground && !prim.reverse;
        const columns = Math.max(1, referencePixels(prim.size[0])), rows = Math.max(1, referencePixels(prim.size[1]));
        const drawn = paceFaceAtField(table, columns, rows);
        if (!drawn.scaled) {
            if (space) return table.space;
            if (withBackground) return table.characterWithBackground;
            return drawn.face[5] ? table.largerCharacter : table.character;
        }
        const cellRows = Math.min(height, PACE_TALLEST_CELL);
        const pixels = Math.min(width * cellRows, table.scaledCharacterPixelCap || Infinity);
        const cappedPixels = table.scaledCharacterPixelCap ? pixels : 0;
        if (space) return table.scaledSpace + table.scaledSpacePixel * cappedPixels;
        return table.scaledCharacter + table.scaledCharacterRow * cellRows + table.scaledCharacterPixel * cappedPixels;
    };

    /** Microseconds the receiver took to draw a figure as the interpreter emits it. */
    const paceFigure = (table, prim) => {
        const t = table;
        switch (prim.kind) {
            case 'char': return paceCharacter(t, prim);
            case 'point': return t.point;
            case 'scroll': return t.scroll;
            case 'line': {
                const lengths = paceOutlineLengths(prim.points, false);
                return t.line + t.lineHorizontalPixel * lengths.horizontal + t.lineVerticalPixel * lengths.vertical +
                    t.lineSlopingPixel * lengths.sloping;
            }
            case 'rect': {
                const width = Math.abs(prim.size[0]) * PACE_PIXELS_PER_UNIT, height = Math.abs(prim.size[1]) * PACE_PIXELS_PER_UNIT;
                if (!prim.filled) return t.rectOutline + t.rectOutlineHorizontalPixel * 2 * width + t.rectOutlineVerticalPixel * 2 * height;
                const far = [prim.origin[0] + prim.size[0], prim.origin[1] + prim.size[1]];
                return t.rectFill + t.rectFillRow * paceRowsSpanned([prim.origin, far]) + t.rectFillPixel * paceOnScreenPixels(prim.origin, prim.size);
            }
            case 'poly': {
                const vertices = prim.points.length;
                if (!prim.filled) {
                    const lengths = paceOutlineLengths(prim.points, true);
                    return t.polyOutlineVertex * vertices + t.polyOutlineHorizontalPixel * lengths.horizontal +
                        t.polyOutlineVerticalPixel * lengths.vertical + t.polyOutlineSlopingPixel * lengths.sloping;
                }
                return t.polyFillVertex * vertices + t.polyFillRow * paceRowsSpanned(prim.points) + t.polyFillPixel * paceEnclosedPixels(prim.points);
            }
            case 'arc': {
                const curve = arcToPolyline(prim.points, 1 / 512);
                if (!prim.filled) return t.arcOutline + t.arcLengthPixel * paceSteppedLength(curve, false);
                return t.arcFilled + t.arcLengthPixel * paceSteppedLength(curve, true) + t.arcFillRow * paceRowsSpanned(curve) +
                    t.arcFillPixel * paceEnclosedPixels(curve);
            }
            case 'incr': return t.incrementalPoints + t.incrementalPel * (prim.incr ? prim.incr.length : 0);
            default: return 0;
        }
    };
    const SELECT_COLOR_SLACK = 0, SELECT_COLOR_ABSORBED = 14;     // (one command's worth: a longer run is broken already)
    const PACE_PDI = {
        0x20: 'reset', 0x21: 'domain', 0x22: 'text', 0x23: 'texture', 0x24: 'pointSet', 0x25: 'pointSet',
        0x38: 'field', 0x3C: 'setColor', 0x3D: 'wait', 0x3E: 'selectColor', 0x3F: 'blink'
    };
    const pacePdi = (table, opcode) => table[PACE_PDI[opcode] || 'drawingCommand'];
    const paceC0 = (table, code) => {
        if (code === 0x1B || code === 0x0C) return 0;                     // ESC: as its C1; CS: as the clear
        if (code === 0x0E || code === 0x0F || code === 0x19 || code === 0x1D) return table.shift;
        if (code >= 0x08 && code <= 0x0B || code === 0x0D || code === 0x1E) return table.cursorMove;
        if (code === 0x1C) return table.aps;
        if (code === 0x1F) return table.nsr;
        return table.otherC0;
    };
    const paceC1 = (table, control) => {
        if ((control >= 0x4A && control <= 0x4D) || control === 0x4F) return table.sizeControl;   // the size controls
        if (control === 0x4E || control === 0x5E) return table.blinkControl;                       // BLINK START / STOP
        return table.otherC1;
    };
    /** Rows a filled figure covers, as [low, high] in unit-screen y, for the sweep. */
    const paceFillRows = (prim) => {
        if (!prim.filled) return null;
        let points = prim.points || [];
        if (prim.kind === 'rect') points = [prim.origin, [prim.origin[0] + prim.size[0], prim.origin[1] + prim.size[1]]];
        else if (prim.kind === 'arc') points = arcToPolyline(prim.points, 1 / 512);
        else if (prim.kind !== 'poly') return null;
        if (!points.length) return null;
        let low = Infinity, high = -Infinity;
        for (const [, y] of points) { low = Math.min(low, y); high = Math.max(high, y); }
        low = Math.max(low, 0); high = Math.min(high, DISPLAY_HEIGHT);
        return high > low ? [low, high] : null;
    };

    class Interpreter {
        constructor(grid = [256, 200], { font = null, pace = 'off' } = {}) {
            this.grid = grid;
            this.paceTable = PACE_TABLES[pace] || null;      // a receiver's drawing times (decode-orc PR #328), or none
            this.classicPace = pace === 'classic';            // the viewer's original fixed time per figure
            this.decoderFont = resolveDecoderFont(font);
            this.prims = [];
            this.resetDecoder();
        }

        resetEnv() {
            this.g = [SET_PRIMARY, SET_PDI, SET_SUPPLEMENTARY, SET_MOSAIC];   // G0–G3
            this.locked = 0;
            this.invoked = 0;
            this.single = false;
        }

        resetDecoder() {
            this.resetEnv();
            this.fmt = [1, 3, false];
            this.pel = [0.0, 0.0];
            this.text = new TextState();
            this.line_tex = 0; this.pattern = 0; this.highlight = false; this.mask_size = FIELD_NORMAL;
            this.color = new ColorState();
            this.field_origin = [0.0, 0.0];
            this.field_size = [1.0, 1.0];
            this.cellAddressed = false;
            this.word = { open: false };
            this.lineWrapped = false;
            this.cursor = this.home();
            this.dp = [0.0, 0.0];                     // drawing point
            this.blink = new Array(16).fill(null);
            this.blinkOrder = [];
            this.c1Blink = null;
            this.macros = new Map();
            this.drcs = new Map();
            this.masks = [new FillMask(), new FillMask(), new FillMask(), new FillMask()];
            this.storage = 0;
        }

        home() { return [0.0, DISPLAY_HEIGHT - Math.abs(this.text.field[1])]; }

        nsrReset() {
            this.resetEnv();
            this.fmt = [1, 3, false];
            this.pel = [0.0, 0.0];
            this.text.reset();
            this.field_origin = [0.0, 0.0];
            this.field_size = [1.0, 1.0];
            this.line_tex = 0; this.pattern = 0; this.highlight = false; this.mask_size = FIELD_NORMAL;
            this.color.resetDrawingToWhite();
            this.c1Blink = null;
        }

        applyCaptionState() {
            this.nsrReset();
            this.cursor = [0.0, 0.0];
            this.dp = [0.0, 0.0];
            this.color.write(0, TRANSPARENT);
            this.color.write(1, BLACK);
            this.color.write(7, WHITE);
            this.color.selectMappedWithBackground(7, 1);
        }

        drcsSize() {
            const [gridWidth, gridHeight] = this.grid;
            const columns = Math.abs(this.text.field[0]) / (1.0 / gridWidth);
            const rows = Math.abs(this.text.field[1]) / (DISPLAY_HEIGHT / gridHeight);
            return [Math.min(Math.max(roundHalfEven(columns), 1), 256), Math.min(Math.max(roundHalfEven(rows), 1), 256)];
        }

        /** Interpret one record's NAPLPS bytes. keepDisplay draws over the previous record (a "More" chain). */
        run(recordBytes, keepDisplay = false) {
            this.cellAddressed = isCellAddressed(recordBytes);
            this.macrosDefined = new Set();
            this.macrosInvoked = new Set();
            this.lint = 0;                            // grammar problems, for settling tied votes
            this.lintSevere = 0;
            this.firstSevereAt = -1;
            this.firstProblemAt = -1;
            this.problemsAt = [];
            const carried = keepDisplay ? this.prims : [];
            this.prims = carried;
            // Timeline for on-screen playback: primitives with their times, screen clears, color-map
            // and blink changes. Time = WAIT pauses (§5.3.2.8) + the receiver's drawing times (`pace`).
            this.clock = 0.0;
            this.events = [];
            for (const prim of carried) { prim.t = 0.0; this.events.push(['p', 0.0, prim]); }
            this._lastMapSnapshot = null;
            this._lastBlinkSnapshot = null;
            this.snapState();
            this.frames = [];                         // byte streams being read: the record, then macros
            this.collecting = null;
            this.body = [];
            this.def_code = 0;
            this.def_transmit = false;
            this.drcs_target = null;
            this.mask_target = null;
            this.have_last_drcs = false;
            this.last_drcs = 0x7F;
            this.last_graphic = null;
            this.def_frame = 0;
            this.def_had_code = false;
            this.wrap = 0;                            // 0 none, 1 armed, 2 after APR, 3 after APD
            // A byte failing odd parity (§3.3) is known to be wrong. A PDI opcode failing it is skipped, as the
            // TU-2000x did (decode-orc PR #328). Of the C0 controls only CS and CAN failing it are dropped: decode-orc
            // drops them all, but in a voted record a control failing parity is often the right control with its
            // parity bit lost, and on the samples here dropping the rest (APH, SI, ESC …) did more harm than good.
            // Transparent controls are stripped. A record passed without parity (no byte with b8 set) has nothing to test.
            const carriesParity = Array.prototype.some.call(recordBytes, (byte) => (byte & 0x80) !== 0);
            const kept = [], parityFailed = [];
            // Where a lost stretch lay (its bytes left 0x00, which fails odd parity: no byte that arrived reads so),
            // as the position in the kept bytes the stretch came before
            this.holeAt = new Set();
            // With traceRoles set, how each byte of the record was read is kept in this.roles (see readRoles())
            // The kept bytes' positions in the record, so a problem found by the grammar check is placed in the record
            // itself (positions there skip the stripped bytes, the NULs of a lost packet among them)
            const roles = this.traceRoles ? new Uint8Array(recordBytes.length) : null;
            const keptIndex = roles || this.checkingOnly ? [] : null;
            this.keptIndex = keptIndex;
            for (let i = 0; i < recordBytes.length; i++) {
                const raw = recordBytes[i], byte = raw & 0x7F, failed = carriesParity && !ODD_PARITY[raw & 0xFF];
                if (byte < 0x20 && (TRANSPARENT_C0.has(byte) || (failed && (byte === 0x0C || byte === CAN)))) {
                    if (raw === 0x00 && carriesParity) this.holeAt.add(kept.length);
                    if (roles) roles[i] = ROLE_TRANSPARENT;
                    continue;
                }
                kept.push(byte);
                parityFailed.push(failed);
                if (keptIndex) keptIndex.push(i);
            }
            this.roles = roles;
            this.frames.push({ bytes: kept, position: 0, parityFailed: carriesParity ? parityFailed : null });
            let steps = 0;
            while (this.frames.length) {
                steps++;
                if (steps > 400000) break;              // guard against loops in damaged data
                let traceFrom = -1, role = ROLE_UNREAD;
                if (roles && this.frames.length === 1 && this.frames[0].position < kept.length) {
                    traceFrom = this.frames[0].position;
                    role = this.roleOf(kept[traceFrom]);
                }
                if (!this.step()) {
                    this.frames.pop();
                    if (this.frames.length && this.def_frame >= this.frames.length) this.def_frame = this.frames.length - 1;
                }
                if (traceFrom >= 0 && this.frames.length) {
                    for (let k = traceFrom; k < this.frames[0].position && k < keptIndex.length; k++) roles[keptIndex[k]] = role;
                }
            }
            // A macro definition the record never ends swallows the rest of the page: a misread byte read as ESC 4/0
            // (DEF MACRO) blanks it. Counted as severe for the grammar check when it takes most of what was left
            if (this.collecting === 'macro' && !this.def_transmit && this.def_frame === 0 &&
                this.def_record_length - this.def_began > 64) {
                this.lintSevere++;
                const began = this.recordPosition(this.def_began);
                if (this.firstSevereAt < 0 || began < this.firstSevereAt) this.firstSevereAt = began;
            }
            this.endDefinition();
            this.snapState();
            // The digits this record leaves linked: the macros 2/0 to 2/9 it defined and kept, and never ran itself
            // (Table D1 item 7: "Macros may be accessed by user input mechanisms, for example, keys"; decode-orc PR #328)
            this.linkedKeys = 0;
            for (let key = 0; key < LINKED_KEY_COUNT; key++) {
                const code = FIRST_LINKED_MACRO + key, macro = this.macros.get(code);
                if (this.macrosDefined.has(code) && !this.macrosInvoked.has(code) && macro && !macro[1]) this.linkedKeys |= 1 << key;
            }
            // The transmit macros (DEFT, §6.2.8.3) this record defined: kept by the terminal, not drawn, for a key of
            // the viewer to call up. CBS's 1983 ExtraVision put a quiz's answers in one named "R" and wrote "For
            // answer, press REVEAL" (WBBM 1983-03-15, page 91)
            this.transmitKeys = [...this.macrosDefined].filter((code) => this.macros.get(code)?.[1]).sort((a, b) => a - b);
            const finalMap = this.color.map;
            for (const prim of this.prims) {
                if (prim.caddr >= 0) prim.color = finalMap[pythonMod(prim.caddr, 16)];
                if (prim.baddr >= 0) prim.background = finalMap[pythonMod(prim.baddr, 16)];
                if (prim.blink_addr >= 0) prim.blink_to = finalMap[pythonMod(prim.blink_addr, 16)];
            }
            return {
                prims: [...this.prims], color_map: [...finalMap], drcs: new Map(this.drcs),
                masks: [...this.masks], events: this.events, end: this.clock, sweep: this.paceTable ? this.paceTable.sweep : null
            };
        }

        /** A position among the kept bytes as a position in the record as received. */
        recordPosition(position) {
            const index = this.keptIndex;
            if (!index || !index.length) return position;
            return position < index.length ? index[position] : index[index.length - 1] + 1 + (position - index.length);
        }

        /** Count a problem that wrecks the page (a late clear or RESET, a CAN) and where in the record it was. */
        /** A grammar problem that is not severe, and where the first one was. */
        noteProblem() {
            this.lint += 1;
            if (this.frames.length) {
                const at = this.recordPosition(this.frames[0].position);
                if (this.firstProblemAt < 0) this.firstProblemAt = at;
                if (this.problemsAt.length < 64) this.problemsAt.push(at);
            }
        }

        noteSevere() {
            this.lintSevere++;
            if (this.firstSevereAt < 0 && this.frames.length) this.firstSevereAt = this.recordPosition(this.frames[0].position);
        }

        /** Record a color-map or blink event if either changed since the last snapshot. */
        snapState() {
            if (this.checkingOnly) return;                   // the grammar check needs no playback events
            const mapSnapshot = this.color.map.join(','), blinkSnapshot = JSON.stringify(this.blink);
            if (mapSnapshot !== this._lastMapSnapshot) {
                this._lastMapSnapshot = mapSnapshot;
                this.events.push(['map', this.clock, [...this.color.map]]);
            }
            if (blinkSnapshot !== this._lastBlinkSnapshot) {
                this._lastBlinkSnapshot = blinkSnapshot;
                this.events.push(['blink', this.clock, [...this.blink]]);
            }
        }

        get frame() { return this.frames[this.frames.length - 1]; }

        /** How the record's next byte will be read (for readRoles()): with what follows it, as one command. */
        roleOf(byte) {
            if ((this.collecting === 'macro' || this.collecting === 'macrox') && this.def_frame === 0) return ROLE_DEFINITION;
            if (byte < 0x20) return ROLE_CONTROL;
            const set = this.g[this.invoked];
            if (set === SET_PDI) return ROLE_PDI;
            if (set === SET_MACRO || set === SET_NULL) return ROLE_OTHER;
            return ROLE_TEXT;
        }

        step() {
            const frame = this.frame, { bytes } = frame, position = frame.position;
            if (position >= bytes.length) return false;
            const byte = bytes[position];
            frame.position = position + 1;
            const fromDefiningFrame = this.frames.length - 1 === this.def_frame;
            if (this.collecting === 'macro' || this.collecting === 'macrox') {
                if (fromDefiningFrame) {
                    if (byte === ESC) {
                        const [kind, length, , c1Code] = parseEscape(bytes, frame.position);
                        if (kind === 'c1' && DEFINITION_C1.has(c1Code)) {
                            frame.position += length - 1;
                            this.endDefinition();
                            this.execC1(c1Code);
                            return true;
                        }
                    }
                    if (this.collecting === 'macro') {
                        this.body.push(byte);
                        if (this.paceTable) this.pace(this.paceTable.definitionByte);
                        return true;
                    }
                    const start = frame.position - 1;           // macro defined and executed at once
                    this.execByte(byte);
                    const defining = this.frames[this.def_frame];
                    for (let k = start; k < defining.position; k++) this.body.push(defining.bytes[k]);
                    return true;
                }
                this.execByte(byte);
                return true;
            }
            if ((this.collecting === 'drcs' || this.collecting === 'mask') && fromDefiningFrame && !TRANSPARENT_C0.has(byte)) {
                let terminates = false;
                if (byte === ESC) {
                    const [kind, , , c1Code] = parseEscape(bytes, frame.position);
                    terminates = kind === 'c1' && DEFINITION_C1.has(c1Code);
                }
                if (!terminates) this.def_had_code = true;
            }
            this.execByte(byte);
            return true;
        }

        execByte(byte) { if (byte < 0x20) this.execC0(byte); else this.execGraphic(byte); }

        execC0(byte) {
            if (TRANSPARENT_C0.has(byte)) return;
            // §6.2.7.11: a word is ended by "any C-set character defined at the presentation layer except SO, SI,
            // SS2 and SS3", which takes in ESC and with it every C1 control
            if (byte !== 0x0E && byte !== 0x0F && byte !== 0x19 && byte !== 0x1D) this.word.open = false;
            if (this.paceTable) this.pace(paceC0(this.paceTable, byte));
            const frame = this.frame;
            if (byte === ESC) {
                const [kind, length, slot, value] = parseEscape(frame.bytes, frame.position);
                frame.position += length - 1;
                if (kind === 'bad' || kind === 'unsup' || kind === 'trunc') this.noteProblem();
                if (kind === 'desig') this.g[slot] = value;
                else if (kind === 'shift') { this.locked = this.invoked = slot; this.single = false; }
                else if (kind === 'c1') this.execC1(value);
                return;
            }
            switch (byte) {
                case 0x0F: this.locked = this.invoked = 0; this.single = false; break;   // SI
                case 0x0E: this.locked = this.invoked = 1; this.single = false; break;   // SO
                case 0x19: this.invoked = 2; this.single = true; break;                  // SS2
                case 0x1D: this.invoked = 3; this.single = true; break;                  // SS3
                case 0x08: this.moveBy('back'); break;                                    // APB
                case 0x09: this.moveBy('fwd'); break;                                     // APF
                case 0x0A:                                                                // APD
                    if (this.scrollText && (this.classicPace || this.paceTable)) this.clock = Math.min(this.clock + TELETYPE_CHARACTER_SECONDS, 15 * 60);
                    if (this.wrap === 1) { this.wrap = 3; return; }
                    if (this.wrap === 2) { this.wrap = 0; return; }
                    this.moveBy('down');
                    break;
                case 0x0B: this.moveBy('up'); break;                                      // APU
                case 0x0D:                                                                // APR
                    if (this.wrap === 1) { this.wrap = 2; return; }
                    if (this.wrap === 3) { this.wrap = 0; return; }
                    this.moveCursor([this.field_origin[0], this.cursor[1]]);
                    break;
                case 0x0C:                                                                // CS (clear screen)
                    if (this.color.mode === 2) this.clearDisplay(this.color.background(), this.color.bg_addr);
                    else this.clearDisplay(BLACK, -1);
                    this.moveCursor(this.home());
                    break;
                case 0x1E: this.moveCursor(this.home()); break;                           // APH
                case NSR: {                                                               // non-selective reset
                    this.nsrReset();
                    const { bytes, position } = frame;
                    if (position + 1 < bytes.length) {
                        const rowByte = bytes[position] & 0x7F, columnByte = bytes[position + 1] & 0x7F;
                        if (rowByte >= 0x40 && rowByte <= 0x7F && columnByte >= 0x40 && columnByte <= 0x7F) {
                            frame.position += 2;
                            const cellWidth = Math.abs(this.text.field[0]), cellHeight = Math.abs(this.text.field[1]);
                            this.moveCursor([(columnByte & 0x3F) * cellWidth, DISPLAY_HEIGHT - ((rowByte & 0x3F) + 1) * cellHeight]);
                            return;
                        }
                        if (rowByte >= 0x20 && rowByte < 0x40 && columnByte >= 0x20 && columnByte < 0x40) frame.position += 2;
                    }
                    this.moveCursor(this.home());
                    break;
                }
                case CAN:                                                                              // cancel macros
                    if (this.prims.length >= 20) { this.lint += 2; this.noteSevere(); }
                    this.frames.length = 1;
                    break;
                case APS: {                                                               // active position set
                    const { bytes, position } = frame;
                    if (position + 1 >= bytes.length) return;
                    const rowByte = bytes[position], columnByte = bytes[position + 1];
                    if (rowByte < 0x20 || columnByte < 0x20) return;
                    frame.position += 2;
                    const cellWidth = Math.abs(this.text.field[0]), cellHeight = Math.abs(this.text.field[1]);
                    this.moveCursor([((columnByte & 0x7F) - 32) * cellWidth, ((rowByte & 0x7F) - 32) * cellHeight]);
                    break;
                }
                default: break;
            }
        }

        clearDisplay(color, address) {
            if (this.prims.length >= 20) { this.lint += 4; this.noteSevere(); }
            this.prims = [];
            const started = this.clock;
            this.pace(this.paceTable ? this.paceTable.clear : 0);
            this.snapState();
            this.events.push(['clear', this.clock, this.clock - started]);
            if (color === BLACK && address < 0) return;
            const fill = new Primitive('rect');
            fill.filled = true;
            fill.origin = [0.0, 0.0];
            fill.size = [1.0, DISPLAY_HEIGHT];
            fill.points = [[0.0, 0.0], [1.0, DISPLAY_HEIGHT]];
            fill.mode = this.color.mode;
            fill.color = color;
            fill.caddr = address;
            fill.daddr = address >= 0 ? address : this.color.draw_addr;
            fill.t = this.clock;
            this.prims.push(fill);
            this.events.push(['p', this.clock, fill]);
        }

        execC1(code) {
            if (this.paceTable) this.pace(paceC1(this.paceTable, code));
            if (code >= 0x40 && code <= 0x44) {                    // DEF MACRO / DEFP / DEFT / DEF DRCS / DEF TEXTURE
                const terminated = this.collecting;
                this.endDefinition();
                if (code === 0x43 && terminated === 'drcs' && this.have_last_drcs) {
                    this.beginDefinition('drcs', this.last_drcs >= 0x7F ? 0x20 : this.last_drcs + 1);
                    return;
                }
                const frame = this.frame;
                let definedCode = 0;
                if (frame.position < frame.bytes.length) {
                    definedCode = frame.bytes[frame.position];
                    if (definedCode >= 0x20) frame.position++; else return;
                }
                if (code === 0x40) { this.def_transmit = false; this.beginDefinition('macro', definedCode); }
                else if (code === 0x41) { this.def_transmit = false; this.beginDefinition('macrox', definedCode); }
                else if (code === 0x42) { this.def_transmit = true; this.beginDefinition('macro', definedCode); }
                else if (code === 0x43) this.beginDefinition('drcs', definedCode);
                else this.beginDefinition('mask', definedCode);
                return;
            }
            switch (code) {
                case 0x45: this.endDefinition(); break;                       // END
                case 0x46: {                                                  // REPEAT
                    const frame = this.frame;
                    if (frame.position >= frame.bytes.length || this.last_graphic === null) return;
                    const count = frame.bytes[frame.position];
                    if (count < 0x40) return;
                    frame.position++;
                    const graphic = this.last_graphic;
                    for (let n = 0; n < (count & 0x3F); n++) this.execGraphic(graphic);
                    break;
                }
                case 0x47: {                                                  // REPEAT TO END OF LINE
                    if (this.last_graphic === null) return;
                    const cellWidth = Math.abs(this.text.field[0]);
                    if (cellWidth <= 0) return;
                    const rightEdge = this.field_origin[0] + Math.abs(this.field_size[0]);
                    const graphic = this.last_graphic, maxRepeats = Math.trunc(1.0 / cellWidth) + 1;
                    for (let n = 0; n < maxRepeats; n++) {
                        if (this.cursor[0] + cellWidth > rightEdge) break;
                        this.execGraphic(graphic);
                    }
                    break;
                }
                case 0x48: this.text.reverse = true; break;
                case 0x49: this.text.reverse = false; break;
                case 0x4A: this.text.field = [1.0 / 80.0, 5.0 / 128.0]; break;   // small text
                case 0x4B: this.text.field = [1.0 / 32.0, 3.0 / 64.0]; break;    // medium text
                case 0x4C: this.text.field = FIELD_NORMAL; break;                // normal size
                case 0x4D: this.text.field = [1.0 / 40.0, 5.0 / 64.0]; break;    // double height
                case 0x4F: this.text.field = [1.0 / 20.0, 5.0 / 64.0]; break;    // double size
                case 0x4E:                                                       // BLINK START
                    this.c1Blink = [...BLINK_C1, this.clock];
                    break;
                case 0x5E: this.c1Blink = null; break;                          // BLINK STOP
                case 0x55: this.text.wordWrap = true; break;                    // WORD WRAP ON
                case 0x56: this.text.wordWrap = false; break;                   // WORD WRAP OFF
                case 0x57: this.text.scroll = true; break;                      // SCROLL ON
                case 0x58: this.text.scroll = false; break;                     // SCROLL OFF
                case 0x59: this.text.underlined = true; break;
                case 0x5A: this.text.underlined = false; break;
                default: break;
            }
        }

        execGraphic(byte) {
            const set = this.g[this.invoked];
            if (this.single) { this.invoked = this.locked; this.single = false; }
            if (set === SET_PDI) {
                this.word.open = false;                         // a PDI ends a word (§6.2.7.11)
                if (byte >= 0x20 && byte <= 0x3F) {
                    // An opcode failing parity is skipped; its operands follow as data with no opcode in front
                    const frame = this.frame;
                    if (frame.parityFailed && frame.parityFailed[frame.position - 1]) return;
                    this.execPdi(byte);
                }
                return;
            }
            if (set === SET_MACRO) { this.invokeMacro(byte); return; }
            if (set === SET_NULL) return;
            if (this.text.wordWrap && !this.collecting && !this.wrapWord(byte, set)) return;
            this.last_graphic = byte;
            const character = this.make('char');
            character.char = byte;
            character.rep = { [SET_PRIMARY]: 'P', [SET_SUPPLEMENTARY]: 'S', [SET_MOSAIC]: 'M' }[set] || 'D';
            character.origin = this.cursor;
            character.points = [this.cursor];
            character.size = this.text.field;
            character.rotation = this.text.rotation;
            character.path = this.text.path;
            character.reverse = this.text.reverse;
            character.underlined = this.text.underlined;
            const mark = set === SET_SUPPLEMENTARY && isNonSpacingAccent(byte);
            const advance = this.proportionalAdvance(byte, set, mark, character);
            this.emit(character);
            if (this.word.open) {
                this.word.chars.push(character);
                if (!mark) { this.word.last = this.cursor; this.word.lastAdvance = advance; }
            }
            this.lineWrapped = false;
            if (!mark) this.lineWrapped = this.moveBy('fwd', advance);
        }

        /**
         * WORD WRAP ON (§6.2.7.11, decode-orc PR #328): text is gathered into words, between SPACEs; where a word
         * runs past the end of its line, an automatic APR APD is executed and the part already drawn moves down to
         * the line the wrap went to. A word of letters with an embedded special terminating character may break just
         * after it instead, and a word that began its line is broken where the line ends. The SPACE ending a word that
         * filled its line is dropped. Returns false where the character is not drawn (WCCO 1985-02-20's West Coast
         * Weather turns it on before its forecast, which broke "SHO / WER" and "SECTIO / NS" without it).
         */
        wrapWord(byte, set) {
            const word = this.word;
            if (set !== SET_PRIMARY && set !== SET_SUPPLEMENTARY) { word.open = false; return true; }
            if (byte === 0x20) {
                const dropped = word.open && this.lineWrapped;
                word.open = false;
                return !dropped;
            }
            const letter = set === SET_SUPPLEMENTARY ? (isNonSpacingAccent(byte) || byte >= 0x60)
                : (byte >= 0x41 && byte <= 0x5A) || (byte >= 0x61 && byte <= 0x7A);
            const breaker = set === SET_PRIMARY && '!"$%()[]<>{}^*+-/,.:;=?_~'.includes(String.fromCharCode(byte));
            if (word.open && this.lineWrapped) {
                if (word.atLineStart) word.open = false;
                else {
                    const breakable = word.letters && (letter || breaker) && word.breakAfter > 0;
                    this.carryWord(breakable ? word.breakAfter : 0);
                }
            }
            if (!word.open) {
                const extent = fieldExtent(this.text), [pathX, pathY] = PATH_DIRECTIONS[this.text.path];
                const start = againstEdge(this.cursor, this.confiningArea(extent), extent, -pathX, -pathY);
                this.word = {
                    open: true, chars: [], letters: true, breakAfter: 0, last: null, lastAdvance: 0,
                    atLineStart: Math.abs(start[0] - this.cursor[0]) < 1e-9 && Math.abs(start[1] - this.cursor[1]) < 1e-9
                };
            }
            if (!letter && !breaker) this.word.letters = false;
            else if (breaker && this.word.chars.length) this.word.breakAfter = this.word.chars.length + 1;
            return true;
        }

        /** The word's characters from `from` on moved to where the cursor now is, the start of the next line. */
        carryWord(from) {
            const word = this.word, carried = word.chars.slice(from);
            if (!carried.length) return;
            const begin = carried[0].origin, shift = [this.cursor[0] - begin[0], this.cursor[1] - begin[1]];
            for (const character of carried) {
                character.origin = [character.origin[0] + shift[0], character.origin[1] + shift[1]];
                character.points = character.points.map(([x, y]) => [x + shift[0], y + shift[1]]);
            }
            word.chars = carried;
            // The cursor goes on from the last of them; where that fills the new line, the word ends there
            this.moveCursor([word.last[0] + shift[0], word.last[1] + shift[1]]);
            this.lineWrapped = this.moveBy('fwd', word.lastAdvance);
            if (this.lineWrapped) word.open = false;
        }

        /**
         * How far a character of the repertoire moves the cursor in proportional text (0: the usual step), with its
         * field moved back so its ink starts at the cursor, as both receivers laid it (decode-orc PR #328).
         */
        proportionalAdvance(byte, set, mark, character) {
            const repertoire = set === SET_PRIMARY || set === SET_SUPPLEMENTARY;
            if (!repertoire || !spacedProportionally(this.text)) { this.pendingMarkClass = -1; return 0; }
            const supplementary = set === SET_SUPPLEMENTARY;
            let cls = widthClass(byte, supplementary);
            const atMark = this.pendingMarkClass >= 0 && this.pendingMarkCursor
                && this.pendingMarkCursor[0] === this.cursor[0] && this.pendingMarkCursor[1] === this.cursor[1];
            if (mark) {
                // Its class waits for the letter it is put on (clause 11.1)
                this.pendingMarkClass = atMark ? Math.max(this.pendingMarkClass, cls) : cls;
                this.pendingMarkCursor = this.cursor;
                return 0;
            }
            if (atMark) cls = Math.max(cls, this.pendingMarkClass);
            this.pendingMarkClass = -1;
            const field = this.text.field;
            if (referencePixels(field[0]) < SMALLEST_FIELD_COLUMNS) cls = FULL_WIDTH_CLASS;
            let displacement = proportionalDisplacement(cls, field[0]);
            if (!atMark && field[0] > 0) {
                const codePoint = supplementary ? FONT.SUPPLEMENTARY.codePointAt(byte - 0x20) : byte;
                const extent = inkExtent(codePoint, field, this.decoderFont), offset = extent ? extent[0] / 256 : 0;
                if (offset) {
                    const [x, y] = character.origin;
                    character.origin = [
                        [x - offset, x, x + offset, x][this.text.rotation & 3],
                        [y, y - offset, y, y + offset][this.text.rotation & 3]];
                    character.points = [character.origin];
                }
                // JS-only: Table 1's widths fit the receivers' own narrow letters; a face whose letters are wider runs
                // them together (the default misc-fixed draws "l" 3 pixels wide where the class gives it 2, and at
                // double size "e" 10 wide where the class gives it 9). The next letter starts clear of this one's
                // ink: a pixel clear at double size or more, and at least not over it at normal size, where a pixel
                // more for every letter would run the lines past their ends (KCBS 1986's proportional headings read
                // "Tylenol" and "Shuttle" with their letters run together)
                if (extent) displacement = Math.max(displacement, (extent[1] - extent[0] + 1 + (extent[2] > 1 ? 1 : 0)) / 256);
            }
            return displacement;
        }

        /** The operand bytes that follow a PDI opcode. */
        gatherOperands(opcode = 0) {
            const frame = this.frame, { bytes } = frame, operands = [];
            this.operandsCut = false;
            while (frame.position < bytes.length) {
                const byte = bytes[frame.position];
                // JS-only: a lost stretch of the record (its bytes left 0x00, which no byte with odd parity is) ends
                // the command where it began, as the record's end would: the bytes after it belong to commands whose
                // opcodes were lost with it, and are passed over until the next opcode (KLFY 1985-03-15's Wherehouse
                // Home Computing ad: a rectangle took the operands after a lost half packet as its size and covered
                // the corner of the page). A polygon reads on across it, as decode-orc reads it: the vertices after
                // a lost stretch are most often more of its outline (WCBS 1985-04-12's US Weather map kept its shape)
                if (operands.length && this.frames.length === 1 && this.holeAt && this.holeAt.has(frame.position) && !((opcode >= 0x34 && opcode <= 0x37) || opcode === 0x3A || opcode === 0x3B)) { this.operandsCut = true; break; }
                if (byte >= 0x40 && byte <= 0x7F) { operands.push(byte); frame.position++; continue; }
                if (byte < 0x20 && TRANSPARENT_C0.has(byte)) { frame.position++; continue; }
                break;
            }
            return operands;
        }

        execPdi(opcode) {
            let operandBytes = this.gatherOperands(opcode);
            // The record ended inside this command: words that arrived whole are drawn, a partial last word is not,
            // and a figure only its last word closes (arc, polygon, incremental polygon) is not drawn at all
            const frame = this.frame;
            if (this.frames.length === 1 && (frame.position >= frame.bytes.length || this.operandsCut) && operandBytes.length) {
                if ((opcode >= 0x2C && opcode <= 0x2F) || (opcode >= 0x34 && opcode <= 0x37) || opcode === 0x3B) return;
                if (opcode >= 0x24 && opcode <= 0x38) {
                    const wordBytes = this.fmt[1], whole = operandBytes.length - (operandBytes.length % wordBytes);
                    if (whole === 0) return;
                    operandBytes = operandBytes.slice(0, whole);
                }
            }
            if (this.paceTable) this.pace(pacePdi(this.paceTable, opcode));
            const operands = new OperandReader(operandBytes, [...this.fmt]);
            if (opcode === 0x20) this.pdiReset(operands);
            else if (opcode === 0x21) this.pdiDomain(operands);
            else if (opcode === 0x22) this.pdiText(operands);
            else if (opcode === 0x23) this.pdiTexture(operands);
            else if (opcode === 0x3C) this.pdiSetColor(operands);
            else if (opcode === 0x3E) {
                this.pdiSelectColor(operands);
                // JS-only: SELECT COLOR takes a drawing color and a background at most; a run of operands well past that
                // (a coordinate's worth more) is nearly always the next command's, its opcode misread as an operand (KSLA 1986-07-01's HEADLINES
                // ribbon: SET ARC 0x2F read as 0x4F by its lone intact copy and 15 others, 46 holding 0x2F; the arc
                // went undrawn and the ribbon took the wrong colors)
                if (this.checkingOnly && this.fmt[0]) {
                    const values = Math.ceil(operandBytes.length / this.fmt[0]);
                    if (values > 2 + SELECT_COLOR_SLACK && values <= SELECT_COLOR_ABSORBED) this.noteProblem();
                }
            }
            else if (opcode === 0x3F) this.pdiBlink(operands);
            else if (opcode === 0x3D) {                         // WAIT (§5.3.2.8)
                // The first byte must be the Figure 28 format byte (0x5C), or the whole command is a null operation;
                // each byte after it is a delay in tenths of a second, zero meaning two TV fields (decode-orc PR #328)
                if (!operandBytes.length || (operandBytes[0] & 0x3F) !== 0x1C) return;
                this.snapState();
                for (const byte of operandBytes.slice(1)) this.clock += (byte & 0x3F) ? 0.1 * (byte & 0x3F) : 0.033;
                this.clock = Math.min(this.clock, 15 * 60);
            }
            else if (opcode <= 0x27) this.pdiPoint(opcode, operands);
            else if (opcode <= 0x2B) this.pdiLine(opcode, operands);
            else if (opcode <= 0x2F) this.pdiArc(opcode, operands);
            else if (opcode <= 0x33) this.pdiRect(opcode, operands);
            else if (opcode <= 0x37) this.pdiPoly(opcode, operands);
            else if (opcode === 0x38) this.pdiField(operands);
            else this.pdiIncremental(opcode, operands, operandBytes);
            if (operands.truncated) this.noteProblem();
            // JS-only: a line, arc, rectangle or polygon with no operands draws nothing; as received it is nearly
            // always an operand misread as a command (CBS 1984-02-27 reads 0x5C as 0x3C: "RECT 3C 7F 79")
            else if (this.checkingOnly && opcode >= 0x28 && opcode <= 0x37 && !operandBytes.length) this.noteProblem();
        }

        pdiReset(operands) {
            if (this.prims.length >= 20) { this.lint += 2; this.noteSevere(); }
            const first = operands.empty() ? 0 : operands.fixed(), second = operands.empty() ? 0 : operands.fixed();
            const bit = (value, number) => (value >> (number - 1)) & 1;
            if (bit(first, 1)) { this.fmt = [1, 3, false]; this.pel = [0.0, 0.0]; }
            const colorAction = bit(first, 3) * 2 + bit(first, 2);
            if (colorAction === 1) { this.color.mode = 0; this.color.resetMap(); this.color.setColor(WHITE); }
            else if (colorAction === 2) this.color.resetToMapped(this.color.mode === 0);
            else if (colorAction === 3) this.color.resetToMapped(true);
            const screenAction = bit(first, 6) * 4 + bit(first, 5) * 2 + bit(first, 4);
            if (screenAction === 1 || screenAction === 7) this.clearDisplay(BLACK, -1);
            else if (screenAction === 2 || screenAction === 5 || screenAction === 6)
                this.clearDisplay(this.color.drawing(), this.color.mode === 0 ? -1 : this.color.draw_addr);
            if (bit(second, 1)) {
                this.text.reset();
                this.field_origin = [0.0, 0.0];
                this.field_size = [1.0, 1.0];
                this.moveCursor(this.home());
            }
            if (bit(second, 2)) this.blink = new Array(16).fill(null);
            if (bit(second, 4)) { this.line_tex = 0; this.pattern = 0; this.highlight = false; this.mask_size = FIELD_NORMAL; }
            if (bit(second, 5)) {
                for (const [macroBytes] of this.macros.values()) this.storage -= Math.min(this.storage, macroBytes.length);
                this.macros = new Map();
            }
            if (bit(second, 6)) {
                this.storage -= Math.min(this.storage, 11 * this.drcs.size);
                this.drcs = new Map();
            }
        }

        pdiDomain(operands) {
            if (operands.empty()) return;
            const formerFormat = this.fmt, formerPel = this.pel;
            const first = operands.fixed();
            this.fmt = [(first & 3) + 1, ((first >> 2) & 7) + 1, !!((first >> 5) & 1)];
            if (operands.empty()) return;
            // A DOMAIN declaring 1- or 2-byte coordinates whose own pel arrives in 3 bytes was written by a sender
            // still on 3, and 3 is what its coordinates go on being sent in (decode-orc PR #328)
            if (this.fmt[1] < 3 && operands.remaining() === 3) this.fmt[1] = 3;
            operands.format = [...this.fmt];
            this.pel = operands.coord();
            // JS-only: a DOMAIN with bytes left over after its pel doesn't fit its own header, and is set aside whole,
            // as the receiver it was authored on evidently did: the EVTV "IS AT THE WHEREHOUSE!" ad (CBS 1985-06-29)
            // sends one whose pel would be 84 by 13 pixels, which sweeps every outline across the page, and its
            // design (navy panels on orange) shows only with the pel left as it was
            if (!operands.empty()) {
                this.fmt = formerFormat;
                this.pel = formerPel;
                if (this.checkingOnly) this.noteProblem();
            }
        }

        pdiText(operands) {
            if (operands.empty()) return;
            const first = operands.fixed(), text = this.text;
            text.rotation = first & 3;
            text.path = (first >> 2) & 3;
            text.ics = (first >> 4) & 3;
            if (!operands.empty()) {
                const second = operands.fixed();
                text.irs = second & 3;
                text.move = (second >> 2) & 3;
            }
            if (!operands.empty()) text.field = operands.coord();
        }

        pdiTexture(operands) {
            if (operands.empty()) return;
            const first = operands.fixed();
            this.line_tex = first & 3;
            this.highlight = !!((first >> 2) & 1);
            this.pattern = (first >> 3) & 7;
            if (!operands.empty()) this.mask_size = operands.coord();
        }

        pdiSetColor(operands) {
            if (operands.empty()) { this.color.setTransparent(); return; }
            let first = true, address = 0;
            while (!operands.empty()) {
                const color = operands.color();
                if (first) { this.color.setColor(color); address = this.color.draw_addr; first = false; continue; }
                if (this.color.mode === 0) { this.color.setColor(color); continue; }
                address = nextMapAddress(address);
                if (address === null) break;
                this.color.write(address, color);
            }
        }

        pdiSelectColor(operands) {
            const bytesPerValue = this.fmt[0];
            const valueCount = bytesPerValue ? Math.ceil(operands.remaining() / bytesPerValue) : 0;
            if (valueCount === 0) { this.color.mode = 0; return; }
            const drawAddress = mapAddressFromOperand(operands.single(), bytesPerValue);
            if (valueCount === 1) { this.color.selectMapped(drawAddress); return; }
            const backgroundAddress = mapAddressFromOperand(operands.single(), bytesPerValue);
            this.color.selectMappedWithBackground(drawAddress, backgroundAddress);
        }

        /**
         * When a blink process defined now with a start delay of `delayTenths` first turns ON (decode-orc PR #328):
         * the delay is counted from the start of the ON interval of the most recently defined active process, the one
         * under way or the next (§5.3.2.7.2), and moved on a period where that has gone by; with none running, the
         * next tenth-of-a-second tick. This is what makes one command's processes chase in step, as the NBC peacock's
         * feathers do.
         */
        firstBlinkOn(delayTenths) {
            const clock = this.clock;
            let newest = null;
            for (let i = this.blinkOrder.length - 1; i >= 0 && !newest; i--) {
                if (this.blink.includes(this.blinkOrder[i])) newest = this.blinkOrder[i];
                else this.blinkOrder.splice(i, 1);
            }
            if (!newest) return Math.ceil(clock * 10 - 1e-9) / 10;
            const [, , onTenths, offTenths, , firstOn] = newest, period = 0.1 * (onTenths + offTenths);
            let start = firstOn;
            if (clock > firstOn && period > 0) {
                start = firstOn + Math.floor((clock - firstOn) / period + 1e-9) * period;
                if (clock - start >= 0.1 * onTenths - 1e-9) start += period;
            }
            start += 0.1 * delayTenths;
            if (start < clock - 1e-9 && period > 0) start += Math.ceil((clock - start) / period - 1e-9) * period;
            return start;
        }

        pdiBlink(operands) {
            if (operands.empty()) { this.blink[this.color.draw_addr] = null; return; }
            let fromAddress = this.color.draw_addr;
            for (; ;) {
                const toAddress = mapAddressFromOperand(operands.single(), this.fmt[0]);
                const onTime = operands.empty() ? 0 : operands.fixed();
                const offTime = operands.empty() ? 0 : operands.fixed();
                const delay = !operands.empty() ? operands.fixed() : 0;
                let process = null;
                if (onTime && offTime) {
                    process = [pythonMod(toAddress, 16), null, onTime, offTime, 0, this.firstBlinkOn(delay)];
                    this.blinkOrder.push(process);
                }
                this.blink[pythonMod(fromAddress, 16)] = process;
                if (operands.empty()) return;
                fromAddress = nextMapAddress(fromAddress);
                if (fromAddress === null) return;
            }
        }

        // Figures keep the coordinates the record gave and are clipped where they are drawn (decode-orc PR #328)
        resolve(point) { return point; }

        /** A polygon, arc or incremental polygon with a vertex off the unit screen is not drawn (TU-2000x behavior). */
        static offScreen(points) {
            return points.some(([x, y]) => !(x >= 0 && x < 1 && y >= 0 && y < 1));
        }

        pdiPoint(opcode, operands) {
            const relative = opcode === 0x25 || opcode === 0x27, visible = opcode === 0x26 || opcode === 0x27;
            const execute = (offset) => {
                const target = relative ? [this.dp[0] + offset[0], this.dp[1] + offset[1]] : offset;
                this.moveDp(target);
                if (visible) {
                    const point = this.make('point');
                    point.origin = target;
                    point.points = [target];
                    this.emit(point);
                }
            };
            // An operand with no data is zero-filled: the origin, or no displacement (§5.3.2.2.5)
            if (operands.empty()) { execute([0.0, 0.0]); return; }
            const traced = this.pointTrace && opcode === 0x24 && this.frames.length === 1 ? [] : null;
            while (!operands.empty()) {
                const offset = operands.coord();
                execute(offset);
                if (traced) traced.push(offset);
                if (operands.truncated) break;
            }
            if (traced && traced.length) {
                const end = this.recordPosition(this.frames[0].position);
                this.pointTrace.push({ from: end - operands.bytes.length - 1, to: end, points: traced });
            }
        }

        pdiLine(opcode, operands) {
            const relative = opcode === 0x29 || opcode === 0x2B, hasStart = opcode === 0x2A || opcode === 0x2B;
            if (operands.empty() && opcode === 0x28) {           // LINE (Absolute) with no data: to the origin
                const line = this.make('line');
                line.origin = this.dp;
                line.points = [this.dp, [0.0, 0.0]];
                this.emit(line);
                this.moveDp([0.0, 0.0]);
                return;
            }
            while (!operands.empty()) {
                let start = this.dp;
                if (hasStart) start = operands.coord();
                const offset = operands.empty() ? [0.0, 0.0] : operands.coord();    // a missing end is zero-filled
                const end = relative ? [start[0] + offset[0], start[1] + offset[1]] : offset;
                const line = this.make('line');
                line.origin = start;
                line.points = [start, end];
                this.emit(line);
                this.moveDp(end);
                if (operands.truncated) return;
            }
        }

        pdiArc(opcode, operands) {
            const filled = opcode === 0x2D || opcode === 0x2F, hasStart = opcode === 0x2E || opcode === 0x2F;
            let start = this.dp;
            if (hasStart) { if (operands.empty()) return; start = this.resolve(operands.coord()); }
            if (operands.empty()) return;
            const arc = this.make('arc');
            arc.filled = filled;
            arc.origin = start;
            arc.points = [start];
            let previous = start;
            while (!operands.empty() && arc.points.length < 256) {
                const offset = operands.coord();
                previous = this.resolve([previous[0] + offset[0], previous[1] + offset[1]]);
                arc.points.push(previous);
                if (operands.truncated) break;
            }
            if (arc.points.length < 2) return;
            if (arc.points.length === 2) arc.points.push(start);       // two points: a full circle
            const end = arc.points[arc.points.length - 1];
            if (!Interpreter.offScreen(arc.points)) this.emit(arc); else this.noteOffScreen();
            this.moveDp(end);
        }

        pdiRect(opcode, operands) {
            const filled = opcode === 0x31 || opcode === 0x33, hasStart = opcode === 0x32 || opcode === 0x33;
            while (!operands.empty()) {
                let start = this.dp;
                if (hasStart) { start = this.resolve(operands.coord()); if (operands.empty()) return; }
                const extent = operands.coord();
                const corner = this.resolve([start[0] + extent[0], start[1] + extent[1]]);
                const rect = this.make('rect');
                rect.filled = filled;
                rect.origin = start;
                rect.size = [corner[0] - start[0], corner[1] - start[1]];
                rect.points = [start, corner];
                this.emit(rect);
                this.moveDp(this.resolve([start[0] + extent[0], start[1]]));
                if (operands.truncated) return;
            }
        }

        pdiPoly(opcode, operands) {
            const filled = opcode === 0x35 || opcode === 0x37, hasStart = opcode === 0x36 || opcode === 0x37;
            let start = this.dp;
            if (hasStart) { if (operands.empty()) return; start = this.resolve(operands.coord()); }
            const poly = this.make('poly');
            poly.filled = filled;
            poly.origin = start;
            poly.points = [start];
            let previous = start;
            while (!operands.empty() && poly.points.length < 256) {
                const offset = operands.coord();
                if (offset[0] === 0.0 && offset[1] === 0.0) continue;
                previous = this.resolve([previous[0] + offset[0], previous[1] + offset[1]]);
                poly.points.push(previous);
                if (operands.truncated) break;
            }
            // A polygon of one or two points is still drawn: its outline is at least one pel (§5.3.2.2.6)
            if (!Interpreter.offScreen(poly.points)) this.emit(poly); else this.noteOffScreen();
            this.moveDp(start);
        }

        pdiField(operands) {
            if (operands.empty()) {
                this.field_origin = [0.0, 0.0];
                this.field_size = [1.0, 1.0];
                this.moveDp(this.field_origin);
                return;
            }
            const first = operands.coord();
            if (operands.empty()) { this.field_origin = this.dp; this.field_size = first; return; }
            const extent = operands.coord();
            this.field_origin = first;
            this.field_size = extent;
            this.moveDp(this.field_origin);
        }

        pdiIncremental(opcode, operands, operandBytes) {
            if (opcode === 0x39) {                                     // INCREMENTAL POINT: a run of pixel colors
                const run = this.make('incr');
                run.origin = this.field_origin;
                run.size = this.field_size;
                run.points = [this.field_origin];
                run.incr = operandBytes.map((byte) => byte & 0x3F);
                this.emit(run);
                return;
            }
            if (operands.empty()) return;                              // INCREMENTAL LINE / POLYGON
            let step = operands.coord();
            const polygon = opcode === 0x3B;
            // Three 2-bit move nibbles per byte, b6 to b1 (Tables 16 and 17): 01 step x, 10 step y, 11 both;
            // 00 makes the next nibble a modifier: 00 toggles drawing (a null for a polygon), 01/10/11 negate x/y/both
            const points = [this.dp], drawn = [];
            let current = this.dp, draw = true, modifierNext = false;
            while (!operands.empty()) {
                const byte = operands.fixed();
                for (let shift = 4; shift >= 0; shift -= 2) {
                    const nibble = (byte >> shift) & 3;
                    if (modifierNext) {
                        if (nibble === 0) { if (polygon) continue; draw = !draw; }
                        else if (nibble === 1) step = [-step[0], step[1]];
                        else if (nibble === 2) step = [step[0], -step[1]];
                        else step = [-step[0], -step[1]];
                        modifierNext = false;
                        continue;
                    }
                    if (nibble === 0) { modifierNext = true; continue; }
                    current = [current[0] + (nibble & 1 ? step[0] : 0), current[1] + (nibble & 2 ? step[1] : 0)];
                    points.push(current);
                    drawn.push(draw);
                }
            }
            if (polygon) {
                // The final point is implicitly the first, and the area is filled; at most 256 vertices
                if (points.length >= 2) {
                    const poly = this.make('poly');
                    poly.filled = true;
                    poly.points = points.slice(0, 256);
                    poly.origin = poly.points[0];
                    if (!Interpreter.offScreen(poly.points)) this.emit(poly); else this.noteOffScreen();
                }
                this.moveDp(points[0]);
                return;
            }
            // Every run of drawn steps is one line through all of its vertices
            let line = null;
            for (let i = 0; i + 1 < points.length; i++) {
                if (!drawn[i]) { if (line) { this.emit(line); line = null; } continue; }
                if (!line) { line = this.make('line'); line.points = [points[i]]; line.origin = points[i]; }
                line.points.push(points[i + 1]);
            }
            if (line) this.emit(line);
            this.moveDp(points[points.length - 1]);
        }

        /** A new primitive carrying the current drawing attributes. */
        make(kind) {
            const prim = new Primitive(kind);
            prim.pel = this.pel;
            prim.line_tex = this.line_tex;
            prim.pattern = this.pattern;
            prim.mask_size = this.mask_size;
            prim.highlighted = this.highlight;
            prim.mode = this.color.mode;
            prim.color = this.color.drawing();
            prim.background = this.color.background();
            if (this.color.mode !== 0) prim.caddr = this.color.draw_addr;
            if (this.color.mode === 2) prim.baddr = this.color.bg_addr;
            prim.daddr = this.color.draw_addr;
            const blink = this.blink[this.color.draw_addr];
            if (blink) {
                prim.blinking = true;
                prim.blink_addr = blink[0];
                prim.blink_to = blink[0] >= 0 ? this.color.map[blink[0]] : blink[1];
            }
            if (this.c1Blink) {
                prim.c1_blink = this.color.mode === 2
                    ? [this.color.bg_addr, null, ...this.c1Blink]
                    : [-1, BLACK, ...this.c1Blink];
            }
            return prim;
        }

        /**
         * JS-only, for the grammar check: a figure off the unit screen is "in error" (§5.3.1), and on the recordings
         * nearly always a damaged byte; it counts as a problem, so a contested reading that keeps it on the screen wins.
         */
        noteOffScreen() { if (this.checkingOnly) this.noteProblem(); }

        emit(prim) {
            if (this.collecting === 'drcs' || this.collecting === 'mask') { this.drawIntoDefinition(prim); return; }
            // JS-only: plain-text messages are typed out at a terminal's speed (TELETYPE_CHARACTER_SECONDS a character,
            // 120 a second, as 1200 baud printed), whatever the receiver's drawing times; a scroll takes no time of its own
            if (this.scrollText && (this.classicPace || this.paceTable) && !this.checkingOnly) {
                this.snapState();
                prim.t = this.clock;
                prim.draw = 0;
                this.prims.push(prim);
                this.events.push(['p', this.clock, prim]);
                if (prim.kind === 'char') this.clock = Math.min(this.clock + TELETYPE_CHARACTER_SECONDS, 15 * 60);
                return;
            }
            if (this.checkingOnly && prim.kind !== 'char' && prim.points.some(([x, y]) => (prim.kind === 'rect' ? !(x >= -1 / 256 && x <= 1 + 1 / 256 && y >= -1 / 256 && y <= 1 + 1 / 256) : !(x > -1 / 256 && x < 1 + 1 / 256 && y > -1 / 256 && y < 1 + 1 / 256)))) this.noteOffScreen();
            if (this.classicPace) {
                // The original nominal drawing speed: the figure appears at once, then a fixed time per kind of figure
                this.snapState();
                prim.t = this.clock;
                prim.draw = 0;
                this.prims.push(prim);
                this.events.push(['p', this.clock, prim]);
                this.clock += (CLASSIC_DRAW_COST[prim.kind] ?? 0.02) * (prim.filled ? 2.0 : 1.0);
                return;
            }
            // The figure is on the screen once the receiver has drawn it; a fill is swept on over that time
            const started = this.clock;
            this.pace(this.paceTable ? paceFigure(this.paceTable, prim) : 0);
            this.snapState();
            prim.t = this.clock;
            prim.draw = this.clock - started;
            this.prims.push(prim);
            this.events.push(['p', this.clock, prim]);
        }

        /** Advance the clock by what the receiver took over a command (nothing with the pace off). */
        pace(microseconds) {
            if (!this.paceTable || !(microseconds > 0) || this.checkingOnly) return;
            // Colour changes made before this belong before it on the clock
            this.snapState();
            this.clock = Math.min(this.clock + microseconds / 1e6, 15 * 60);
        }

        staysOnRow(point) {
            const horizontal = this.text.path === 0 || this.text.path === 1;
            const across = horizontal ? point[1] - this.cursor[1] : point[0] - this.cursor[0];
            const rowHeight = Math.abs(horizontal ? this.text.field[1] : this.text.field[0]);
            return Math.abs(across) < Math.max(rowHeight, 1e-9) * 0.5;
        }

        moveDp(point) {
            this.dp = point;
            if (this.text.move === 0 || this.text.move === 2) {
                const cursor = clampToScreen(point);            // the cursor, unlike a drawing, stays on the screen
                if (!this.staysOnRow(cursor)) this.wrap = 0;
                this.cursor = cursor;
            }
        }

        /** The area the cursor is confined to: the active field where the character field at the cursor lies in it. */
        confiningArea(extent) {
            const [originX, originY] = this.field_origin, [sizeX, sizeY] = this.field_size;
            if (originX === 0 && originY === 0 && sizeX === 1 && sizeY === 1) return UNIT_SCREEN_AREA;
            const shiftX = sizeX < 0 ? 1 / 256 : 0, shiftY = sizeY < 0 ? 1 / 256 : 0;
            const field = [Math.min(originX, originX + sizeX) + shiftX, Math.max(originX, originX + sizeX) + shiftX,
            Math.min(originY, originY + sizeY) + shiftY, Math.max(originY, originY + sizeY) + shiftY];
            return moveFits(field, this.cursor, extent, 1, 1) ? field : UNIT_SCREEN_AREA;
        }

        moveCursor(point) {
            this.wrap = 0;
            this.cursor = clampToScreen(point);
            if (this.text.move === 0 || this.text.move === 1) this.dp = this.cursor;
        }

        moveBy(direction, along = 0) {
            const text = this.text, horizontal = text.path === 0 || text.path === 1;
            // JS-only: a character steps a whole number of reference pixels, the field's width truncated to them, as
            // the pages show the receivers did: the default 1/40 field steps 6/256, not 6.4/256, which is what
            // lets index lines laid out to 42 columns (WIVB's "....p1") end inside their boxes instead of wrapping
            // Turned 90 or 270 degrees, the field's height lies across the screen and its width up it, so those are
            // what a movement along x or y is measured by (§5.3.2.3.4 "depending on the character path and character
            // rotation", decode-orc PR #328): WCIA 1990's network names run up the side of its TV listings
            // JS-only: a record that places its text by row and column (NSR or APS with a position) is laid out on
            // the grid of whole character fields those address, so there a character steps the field exactly and the
            // row stays on that grid: WCBS 1983-04-13 fills 40 columns of 1/40 edge to edge, which whole-pixel steps
            // ended at pixel 240, leaving a black strip down the right of every page
            const turned = (text.rotation & 1) === 1;
            const across = turned ? text.field[1] : text.field[0], up = turned ? text.field[0] : text.field[1];
            const pathExtent = Math.abs(horizontal ? across : up);
            const characterStep = (this.cellAddressed ? pathExtent : Math.max(1, referencePixels(pathExtent)) / 256) * SPACING_FACTORS[text.ics & 3];
            const rowStep = Math.abs(horizontal ? up : across) * ROW_SPACING_FACTORS[text.irs & 3];
            let distance = (direction === 'fwd' || direction === 'back') ? characterStep : rowStep;
            if (direction === 'fwd' && along > 0) distance = along;
            // APB and APF in proportional text step the full-width class (clause 11.1)
            else if ((direction === 'fwd' || direction === 'back') && spacedProportionally(text)) distance = proportionalDisplacement(FULL_WIDTH_CLASS, text.field[0]);
            const [pathX, pathY] = PATH_DIRECTIONS[text.path];
            const [stepX, stepY] = {
                fwd: [pathX, pathY], back: [-pathX, -pathY], down: [pathY, -pathX], up: [-pathY, pathX]
            }[direction];
            let newX = this.cursor[0] + stepX * distance, newY = this.cursor[1] + stepY * distance;
            // Along the usual path too, the edge a character wraps at is the active field's only where the cursor's
            // field lies in it, otherwise the unit screen's (as the other paths, below; decode-orc PR #328): WCCO
            // 1985-02-20's "WEST COAST WEATHER" is written at the top of the page after a FIELD was set around the
            // forecast box, and broke after "WEATH" onto a second row at that box's left edge
            let rightEdge = this.field_origin[0] + Math.abs(this.field_size[0]), leftEdge = this.field_origin[0];
            if (direction === 'fwd' && text.path === 0 && this.confiningArea(fieldExtent(text)) === UNIT_SCREEN_AREA) {
                rightEdge = 1; leftEdge = 0;
            }
            let wrapped = direction === 'fwd' && text.path === 0 && newX + Math.abs(text.field[0]) > rightEdge + 1e-9;
            if (wrapped) { newX = leftEdge; newY -= rowStep; }
            // Along the other paths, a character that would leave the active field (where the cursor's field lies
            // in it) or the unit screen wraps the same way: back to the edge the path starts from, then one row on
            // (§5.3.2.3.6, decode-orc PR #328). KLFY 1991-06-29's "Premium Channels" footnote is sent on the upward
            // path its rotated channel names used, into a FIELD one row high, so each letter wraps to the next
            // "row", which on that path is one field to the right, and the footnote reads across the screen
            else if (direction === 'fwd' && text.path !== 0) {
                const extent = fieldExtent(text), area = this.confiningArea(extent);
                if (!moveFits(area, [newX, newY], extent, stepX, stepY)) {
                    const [startX, startY] = againstEdge(this.cursor, area, extent, -pathX, -pathY);
                    newX = startX + pathY * rowStep;
                    newY = startY - pathX * rowStep;
                    wrapped = true;
                }
            }
            // SCROLL ON (§6.2.7.13): a row down (or up) past the edge of the display area, or of the active field the
            // cursor's field lies in, scrolls everything in it "far enough to bring the next intended character
            // location just into the area or field" (decode-orc PR #328). With scrolling off the cursor stays at
            // the edge, as before (JS-only: decode-orc wraps it to the opposite edge)
            if ((this.text.scroll || this.scrollText) && (direction === 'down' || direction === 'up' || wrapped)) {
                const extent = fieldExtent(text), area = this.scrollArea(extent);
                const rowX = wrapped ? pathY : stepX, rowY = wrapped ? -pathX : stepY;
                if (!moveFits(area, [newX, newY], extent, rowX, rowY)) {
                    const [left, right, bottom, top] = area, [x0, x1, y0, y1] = extent;
                    const displacement = [0, 0];
                    if (rowY < 0) displacement[1] = bottom - (newY + y0);
                    else if (rowY > 0) displacement[1] = top - (newY + y1);
                    else if (rowX < 0) displacement[0] = left - (newX + x0);
                    else if (rowX > 0) displacement[0] = right - (newX + x1);
                    const scroll = this.make('scroll');
                    scroll.origin = [left, bottom];
                    scroll.size = [right - left, top - bottom];
                    scroll.points = [displacement];
                    this.emit(scroll);
                    [newX, newY] = againstEdge([newX, newY], area, extent, rowX, rowY);
                }
            }
            this.moveCursor([newX, newY]);
            if (wrapped) this.wrap = 1;
            return wrapped;
        }

        /** The area a scroll moves: the active field where the cursor's character field lies in it, else the display. */
        scrollArea(extent) {
            const area = this.confiningArea(extent);
            return area === UNIT_SCREEN_AREA ? [0.0, 1.0, 0.0, DISPLAY_HEIGHT] : area;
        }

        beginDefinition(what, code) {
            this.collecting = what;
            this.body = [];
            this.def_code = code;
            this.drcs_target = null;
            this.mask_target = null;
            this.def_frame = this.frames.length ? this.frames.length - 1 : 0;
            this.def_had_code = false;
            this.def_began = this.frames.length ? this.frames[0].position : 0;
            this.def_record_length = this.frames.length ? this.frames[0].bytes.length : 0;
            // The buffer takes the aspect of the character field (DRCS) or mask size: its larger dimension spans the
            // whole unit axis and the other only its share (§6.2.3; decode-orc PR #328)
            const shape = what === 'mask' ? this.mask_size : this.text.field;
            const across = Math.abs(shape[0]), up = Math.abs(shape[1]);
            this.def_extent = across > 0 && up > 0 ? (across >= up ? [1, up / across] : [across / up, 1]) : [1, 1];
            if (what === 'drcs') {
                const [width, height] = this.drcsSize();
                if (code >= 0x20 && code <= 0x7F) {
                    if (!this.drcs.has(code)) {
                        if (this.storage + 11 <= STORAGE_LIMIT) {
                            this.storage += 11;
                            this.drcs.set(code, new DrcsCharacter(code, width, height));
                        }
                    } else this.drcs.set(code, new DrcsCharacter(code, width, height));
                    this.drcs_target = this.drcs.get(code) || null;
                }
                this.last_drcs = code;
                this.have_last_drcs = true;
                return;
            }
            if (what === 'mask') {
                if (!(code >= 0x41 && code <= 0x44)) { this.collecting = null; return; }
                this.mask_target = this.masks[code - 0x41] = new FillMask(16, 16);
            }
        }

        endDefinition() {
            const what = this.collecting;
            if (what === null) return;
            if (what === 'macro' || what === 'macrox') {
                const code = this.def_code;
                if (code >= 0x20 && code <= 0x7F) {
                    const previous = this.macros.get(code);
                    this.macros.delete(code);
                    if (previous) this.storage -= Math.min(this.storage, previous[0].length);
                    if (this.body.length && this.storage + this.body.length <= STORAGE_LIMIT) {
                        this.storage += this.body.length;
                        this.macros.set(code, [[...this.body], this.def_transmit]);
                        if (this.macrosDefined) this.macrosDefined.add(code);
                        if (what === 'macrox' && this.macrosInvoked) this.macrosInvoked.add(code);   // DEFP runs it too
                    }
                }
            } else {
                if (what === 'drcs' && !this.def_had_code && this.drcs_target !== null) {   // empty definition deletes
                    this.drcs.delete(this.def_code);
                    this.storage -= Math.min(this.storage, 11);
                }
                this.dp = [0.0, 0.0];
            }
            this.collecting = null;
            this.body = [];
            this.drcs_target = null;
            this.mask_target = null;
            this.def_transmit = false;
        }

        drawIntoDefinition(prim) {
            const target = this.drcs_target || this.mask_target;
            if (!target || target.w === 0 || target.h === 0) return;
            const black = prim.color === BLACK;
            const surface = new Surface(target.w, target.h);
            const rasteriser = new Rasteriser(surface, target.w, target.h, true, this.decoderFont);
            const [extentX, extentY] = this.def_extent || [1, 1];
            rasteriser.columnsPerUnit = target.w / extentX;
            rasteriser.rowsPerUnit = target.h / extentY;
            drawPrimitive(rasteriser, prim, null, { definition: true, drcs: this.drcs });
            surface.cells.forEach((cell, i) => { if (cell !== -1) target.el[i] = !black; });
        }

        invokeMacro(code) {
            if (this.collecting === 'macrox' && code === this.def_code) return;
            const macro = this.macros.get(code);
            if (!macro || macro[1]) return;
            if (this.macrosInvoked) this.macrosInvoked.add(code);
            if (this.frames.length > MAX_MACRO_DEPTH) return;
            if (this.paceTable) this.pace(this.paceTable.macro);
            this.frames.push({ bytes: macro[0], position: 0 });
        }

        /**
         * Press digit `key`, as a viewer of the page did, and return the page as it then stands (decode-orc PR #328):
         * macro 2/key runs from the state the last run left, over the display it left. Table D1 item 7 has a macro so
         * activated "executed in a contiguous sequence to completion", and what it leaves is where the next key starts,
         * which is how a game keeps its cursor's place between moves. A key with no macro leaves the page as it is.
         */
        /** Call up transmit macro `code` (REVEAL) over the page as the last run left it. */
        pressTransmit(code) {
            const macro = this.macros.get(code);
            const body = macro && macro[1] ? [...macro[0]] : [];
            const linked = this.linkedKeys, transmit = this.transmitKeys;
            const page = this.run(body, true);
            this.linkedKeys = linked;
            this.transmitKeys = transmit;
            return page;
        }

        pressKey(key) {
            const macro = key >= 0 && key < LINKED_KEY_COUNT ? this.macros.get(FIRST_LINKED_MACRO + key) : null;
            const body = macro && !macro[1] ? [...macro[0]] : [];
            const linked = this.linkedKeys;
            const page = this.run(body, true);
            this.linkedKeys = linked;                          // a key press defines nothing new to press
            return page;
        }
    }

    // * * * Receiver raster (naplps_raster.cpp, nabts_raster_view.cpp) * * *
    /** A grid of cells; each holds an ink (an id, or a color inside definitions), or -1 for empty. */
    class Surface {
        constructor(width, height) { this.w = width; this.h = height; this.cells = new Int32Array(width * height).fill(-1); }

        put(column, row, ink) {
            if (column >= 0 && column < this.w && row >= 0 && row < this.h) this.cells[row * this.w + column] = ink;
        }
    }

    const pelSpan = (extent) => Math.max(1, Math.floor(Math.abs(extent) + 0.5));
    // A negative pel is counted back from the drawing point's own cell, as both receivers did (decode-orc PR #328)
    const pelAnchor = (position, extent) => {
        const own = Math.floor(position);
        return extent < 0 ? own - pelSpan(extent) + 1 : own;
    };

    /** Line textures as the Norpak TTX 650 laid them: is the index-th cell along the line lit, for a pel `pel` cells long? */
    const linePatternLit = (texture, pel, index) => {
        const period = texture === 1 ? 2 * pel : 6 * pel;
        const phase = ((index % period) + period) % period;
        if (texture === 1) return phase === 0;                          // dotted
        if (texture === 2) return phase <= 2 * pel;                     // dashed
        if (texture === 3) return phase === 0 || (phase >= 2 * pel && phase <= 4 * pel);   // dot-dash
        return true;
    };

    /** The cells of a straight line as the TTX 650 steps it: from its lower end, error starting at half the major axis. */
    const receiverLineCells = (x0, y0, x1, y1) => {
        if (y1 < y0) [x0, y0, x1, y1] = [x1, y1, x0, y0];
        const dx = x1 - x0, dy = y1 - y0, columnStep = dx >= 0 ? 1 : -1, across = Math.abs(dx);
        const steep = dy > across, major = steep ? dy : across, minor = steep ? across : dy;
        let error = major >> 1, x = x0, y = y0;
        const cells = [[x, y]];
        for (let step = 0; step < major; step++) {
            error += minor;
            if (error >= major) { x += columnStep; y += 1; error -= major; }
            else if (steep) y += 1;
            else x += columnStep;
            cells.push([x, y]);
        }
        return cells;
    };

    // Arcs traced cell by cell as the Norpak TTX 650 traced them (decode-orc PR #328): coordinates in 1/64 cell
    const ARC_UNIT = 64, ARC_LARGEST_CELL = 4096, ARC_MOST_STEPS = 200000, ARC_CLOSING_STEPS = 8;
    const roundHalfAway = (value) => (value < 0 ? -Math.round(-value) : Math.round(value));
    /** The cells of the arc (or circle) through three points, or { collinear } / null when it can't be traced. */
    const arcCells = (cellPoints) => {
        if (cellPoints.length !== 3) return null;
        const units = cellPoints.map(([column, row]) => [roundHalfAway(column * ARC_UNIT), roundHalfAway(row * ARC_UNIT)]);
        if (units.some(([x, y]) => Math.abs(x) > ARC_LARGEST_CELL * ARC_UNIT || Math.abs(y) > ARC_LARGEST_CELL * ARC_UNIT)) return null;
        const [[startX, startY], [middleX, middleY], [endX, endY]] = units;
        const ax = middleX - startX, ay = middleY - startY, bx = endX - middleX, by = endY - middleY;
        const cellOf = (value) => Math.floor(value / ARC_UNIT);
        let offsetX, offsetY, counterClockwise = false;
        const circle = ax + bx === 0 && ay + by === 0;
        if (circle) {                                       // centre half the diameter, truncated, from the start; clockwise
            offsetX = -(ax >> 1);
            offsetY = -(ay >> 1);
        } else {
            const cx = ax + bx, cy = ay + by;
            // Exact integer arithmetic: the products run past 2^53
            const bAx = BigInt(ax), bAy = BigInt(ay), bCx = BigInt(cx), bCy = BigInt(cy);
            const cross = bAx * bCy - bAy * bCx;
            if (cross === 0n) return { collinear: true };
            counterClockwise = cross > 0n;
            const a2 = bAx * bAx + bAy * bAy, c2 = bCx * bCx + bCy * bCy;
            offsetX = -Number((a2 * bCy - c2 * bAy) / (2n * cross));     // BigInt division truncates toward zero
            offsetY = -Number((c2 * bAx - a2 * bCx) / (2n * cross));
        }
        const start = [cellOf(startX), cellOf(startY)], end = [cellOf(endX), cellOf(endY)];
        if ([ax, ay, bx, by, ax + bx, ay + by].every((step) => Math.abs(step) <= ARC_UNIT)) return { path: [start], circle };
        let error = 0;
        const stepRound = () => {
            let stepX, stepY;
            if (counterClockwise) { stepY = offsetX < 0 ? -1 : 1; stepX = offsetY < 0 ? 1 : -1; }
            else { stepY = offsetX < 0 ? 1 : -1; stepX = offsetY < 0 ? -1 : 1; }
            const alongX = error + 2 * stepX * offsetX + ARC_UNIT, alongY = error + 2 * stepY * offsetY + ARC_UNIT;
            const diagonal = alongX + alongY - error;
            if (Math.abs(diagonal) < Math.abs(alongX) && Math.abs(diagonal) < Math.abs(alongY)) {
                offsetX += stepX * ARC_UNIT; offsetY += stepY * ARC_UNIT; error = diagonal;
                return [stepX, stepY];
            }
            if (Math.abs(alongX) <= Math.abs(alongY)) { offsetX += stepX * ARC_UNIT; error = alongX; return [stepX, 0]; }
            offsetY += stepY * ARC_UNIT; error = alongY;
            return [0, stepY];
        };
        let at = start;
        const path = [at];
        for (let steps = 0; steps < ARC_MOST_STEPS; steps++) {
            const [stepX, stepY] = stepRound();
            at = [at[0] + stepX, at[1] + stepY];
            path.push(at);
            if (circle && steps < 2) continue;
            if (Math.abs(end[0] - at[0]) <= 1 && Math.abs(end[1] - at[1]) <= 1) break;
        }
        for (let steps = 0; steps < ARC_CLOSING_STEPS; steps++) {
            const [stepX, stepY] = stepRound();
            const next = [at[0] + stepX, at[1] + stepY];
            if (Math.abs(end[0] - next[0]) > Math.abs(end[0] - at[0]) || Math.abs(end[1] - next[1]) > Math.abs(end[1] - at[1])) break;
            at = next;
            path.push(at);
        }
        path.push(end);
        return { path, circle };
    };

    // Line textures: [on-segments, period] in pel steps (solid, dotted, dashed, dot-dash)
    const LINE_TEXTURES = {
        0: [[[0.0, 1.0]], 1.0], 1: [[[0.0, 0.0]], 2.0],
        2: [[[0.0, 2.0]], 6.0], 3: [[[0.0, 2.0], [4.0, 4.0]], 6.0]
    };
    const TAU = 2 * Math.PI;
    const normaliseAngle = (angle) => { angle %= TAU; return angle < 0 ? angle + TAU : angle; };

    // Arc samples come from sin/cos, whose last-bit rounding differs between JS engines and C
    // libraries. Samples that should fall exactly on a raster row/column (common, since NAPLPS
    // coordinates are dyadic) could then land a hair either side of it. Quantising to 2^-36
    // removes that noise so every engine draws the same pixels.
    const QUANTUM = 2 ** 36;
    const quantise = ([x, y]) => [Math.round(x * QUANTUM) / QUANTUM, Math.round(y * QUANTUM) / QUANTUM];

    /** The arc through start, middle, end as a polyline (a full circle when start = end). */
    const arcToPolyline = (controlPoints, tolerance) => {
        if (controlPoints.length !== 3) return [...controlPoints];
        const [start, middle, end] = controlPoints, polyline = [];
        if (hypot(start[0] - end[0], start[1] - end[1]) < 1e-9) {     // full circle: start and middle are a diameter
            const centreX = (start[0] + middle[0]) / 2, centreY = (start[1] + middle[1]) / 2;
            const radius = hypot(start[0] - middle[0], start[1] - middle[1]) / 2;
            if (radius < 1e-9) return [start];
            const startAngle = Math.atan2(start[1] - centreY, start[0] - centreX);
            const angleStep = Math.sqrt(8 * tolerance / radius);
            const segments = Math.min(Math.max(angleStep > 0 ? Math.ceil(TAU / angleStep) : 1, 3), 8192);
            for (let i = 0; i <= segments; i++) {
                const angle = startAngle + TAU * i / segments;
                polyline.push([centreX + radius * Math.cos(angle), centreY + radius * Math.sin(angle)]);
            }
            return polyline.map(quantise);
        }
        const [ax, ay] = start, [bx, by] = middle, [cx, cy] = end;
        const determinant = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
        if (Math.abs(determinant) < 1e-12) return [start, end];        // collinear: a straight line
        const aSquared = ax * ax + ay * ay, bSquared = bx * bx + by * by, cSquared = cx * cx + cy * cy;
        const centreX = (aSquared * (by - cy) + bSquared * (cy - ay) + cSquared * (ay - by)) / determinant;
        const centreY = (aSquared * (cx - bx) + bSquared * (ax - cx) + cSquared * (bx - ax)) / determinant;
        const radius = hypot(centreX - ax, centreY - ay);
        if (radius < 1e-9) return [start, end];
        const startAngle = Math.atan2(ay - centreY, ax - centreX);
        const toMiddle = normaliseAngle(Math.atan2(by - centreY, bx - centreX) - startAngle);
        let sweep = normaliseAngle(Math.atan2(cy - centreY, cx - centreX) - startAngle);
        if (toMiddle > sweep) sweep -= TAU;                          // go the way that passes the middle point
        const angleStep = Math.sqrt(8 * tolerance / radius);
        const segments = Math.min(Math.max(angleStep > 0 ? Math.ceil(Math.abs(sweep) / angleStep) : 1, 1), 8192);
        for (let i = 0; i <= segments; i++) {
            const angle = startAngle + sweep * i / segments;
            polyline.push([centreX + radius * Math.cos(angle), centreY + radius * Math.sin(angle)]);
        }
        return polyline.map(quantise);
    };

    /** Whether the fill pattern (hatching or a defined mask) covers the point (x, y). */
    const patternCovers = (pattern, pel, maskSize, mask, x, y) => {
        const inBand = (value, pitch) => {
            if (!(Math.abs(pitch) > 1e-9)) return true;
            return (Math.abs(Math.floor(value / Math.abs(pitch))) % 2.0) < 1.0;
        };
        if (pattern === 1) return inBand(x, pel[0]);                       // vertical hatching
        if (pattern === 2) return inBand(y, pel[1]);                       // horizontal hatching
        if (pattern === 3) return inBand(x, pel[0]) || inBand(y, pel[1]);  // cross-hatching
        // A programmable mask the page never defined is not a null pattern here (§5.3.2.4.4, which decode-orc follows):
        // CBS ExtraVision pages fill with mask A without ever defining it (KCBS 1985 has 40 pages that do, none that
        // define it), and they are drawn for a 50% dither. Read as one, it shades the crayons and the camera lens, and
        // gives the four zones of the time-zone map (KCBS p63) the four tones its legend shows. Masks B to D, never
        // defined either, fill solid (read as a dither, the Panasonic logo on KCBS p40 breaks up).
        if (!mask || !(mask.w > 0 && mask.h > 0)) {
            if (pattern !== 4) return true;
            const column = Math.floor(x * 256 + 1e-6), row = Math.floor(y * 256 + 1e-6);   // receiver pixels
            return ((column + row) & 1) === 0;
        }
        const cellWidth = Math.abs(maskSize[0]), cellHeight = Math.abs(maskSize[1]);
        if (!(cellWidth > 1e-9 && cellHeight > 1e-9)) return true;
        let fractionX = (x % cellWidth) / cellWidth, fractionY = (y % cellHeight) / cellHeight;
        if (fractionX < 0) fractionX += 1;
        if (fractionY < 0) fractionY += 1;
        if (maskSize[0] < 0) fractionX = 1 - fractionX;
        if (maskSize[1] < 0) fractionY = 1 - fractionY;
        const maskColumn = Math.min(Math.max(Math.trunc(fractionX * mask.w), 0), mask.w - 1);
        const maskRow = Math.min(Math.max(Math.trunc(fractionY * mask.h), 0), mask.h - 1);
        return mask.el[maskRow * mask.w + maskColumn];
    };

    const GLYPH_INDEX = new Map(FONT.CODES.map((codePoint, index) => [codePoint, index]));

    /** Whole cells of the reference receiver (256 across the unit screen) an extent covers (decode-orc PR #328). */
    /**
     * JS-only: whether a record lays its text out by row and column, addressing CELL_ADDRESSED_POSITIONS places or
     * more with NSR or APS (WCBS 1983-04-13 positions each of its rows so); the NSR at the home position that most
     * records begin with doesn't count. Control codes never occur as operands or text, so the bytes are just scanned.
     */
    const CELL_ADDRESSED_POSITIONS = 4;
    const isCellAddressed = (bytes) => {
        const positions = new Set();
        for (let i = 0; i + 2 < bytes.length; i++) {
            const code = bytes[i] & 0x7F, row = bytes[i + 1] & 0x7F, column = bytes[i + 2] & 0x7F;
            if (code === NSR && row >= 0x40 && column >= 0x40) positions.add((row & 0x3F) * 64 + (column & 0x3F));
            else if (code === APS && row >= 0x20 && column >= 0x20) positions.add((row - 32) * 64 + (column - 32));
            else continue;
            if (positions.size >= CELL_ADDRESSED_POSITIONS) return true;
        }
        return false;
    };

    const referencePixels = (extent) => Math.floor(Math.abs(extent) * 256 + 1e-6);
    const SMALLEST_FIELD_COLUMNS = 6, SMALLEST_FIELD_ROWS = 8;     // Table D1 items 2 and 5(g)

    /** Columns and rows a face leaves over in a field, or -1 where it does not fit. */
    const faceLeftover = (face, columns, rows) => (face[1] > columns || face[2] > rows ? -1 : (columns % face[1]) + (rows % face[2]));

    /**
     * The face a receiver at `gridWidth` draws a `columns` × `rows` field from (decode-orc PR #328).
     * The TTX 650 and TU-2000x held a normal 6×10 generator and a larger 8×12 one, and chose the one that leaves
     * the fewest columns and rows over at the reference grid (the larger on a tie). Above the reference grid the
     * normal generator holds the finer faces too, and takes the finest whose height divides the field.
     */
    const chooseFace = (gridWidth, columns, rows) => {
        const normal = FONT.FACES[0], larger = FONT.FACES.find((face) => face[5]);
        const factor = Math.max(1, Math.floor(gridWidth / 256));
        if (larger) {
            const asNormal = faceLeftover(normal, Math.floor(columns / factor), Math.floor(rows / factor));
            const asLarger = faceLeftover(larger, Math.floor(columns / factor), Math.floor(rows / factor));
            if (asLarger >= 0 && (asNormal < 0 || asLarger <= asNormal)) return larger;
        }
        if (factor === 1) return normal;
        let chosen = null, chosenDivides = false, chosenArea = 0;
        for (const face of FONT.FACES) {
            const [, faceWidth, faceHeight, , , isLarger] = face;
            if (isLarger || faceWidth > columns || faceHeight > rows) continue;
            const divides = rows % faceHeight === 0, area = faceWidth * faceHeight;
            if (chosen !== null) {
                if (chosenDivides && !divides) continue;
                if (divides === chosenDivides && area <= chosenArea) continue;
            }
            chosen = face;
            chosenDivides = divides;
            chosenArea = area;
        }
        return chosen || normal;
    };
    const COMPOSED = new Map((FONT.COMPOSITIONS || []).map(([base, mark, composed]) => [base * 0x110000 + mark, composed]));
    const MARK_FORMS = new Map((FONT.MARK_FORMS || []).map(([mark, overlay, spacing]) => [mark, { overlay, spacing }]));

    /** Table 25's line and triangle graphics, drawn from the character field itself rather than a pattern. */
    const FIELD_GRAPHICS = {
        0x56: 'horizontal', 0x57: 'vertical', 0x58: 'diagonal', 0x59: 'reverseDiagonal',
        0x5A: 'filledDiagonal', 0x5B: 'filledReverseDiagonal', 0x65: 'cross'
    };

    // A field edge is truncated to a whole cell with a little slack, so a field ending on a cell boundary and the
    // next one starting there land on the same side of it (decode-orc PR #328)
    const FIELD_EDGE_SLACK = 1e-6;
    const BASELINE_FRACTION = 0.2;                                  // Table D1 item 2
    const truncatedCell = (position) => Math.floor(position + FIELD_EDGE_SLACK);

    /** One axis of a character field on the surface: `extent` cells from `origin`, towards higher or lower indices. */
    class FieldAxis {
        constructor(origin, extent, direction) { this.origin = origin; this.extent = extent; this.direction = direction; }
        cellsWithin(distance) {
            return this.direction > 0 ? truncatedCell(this.origin + distance) - truncatedCell(this.origin)
                : truncatedCell(this.origin) - truncatedCell(this.origin - distance);
        }
        cells() { return this.cellsWithin(this.extent); }
        /** A field turned to run back along an axis starts from its origin's own cell, as both receivers laid it. */
        surface(index) { return this.direction > 0 ? truncatedCell(this.origin) + index : truncatedCell(this.origin) - index; }
        centre(index) {
            const middle = this.surface(index) + 0.5;
            return this.direction > 0 ? middle - this.origin : this.origin - middle;
        }
    }

    /** What a character puts in its field: lit is its shape. Row 0 is the field's foot. */
    class FieldImage {
        constructor(columns, rows) {
            this.columns = Math.max(0, columns); this.rows = Math.max(0, rows);
            this.lit = new Uint8Array(this.columns * this.rows);
        }
        at(column, row) { return column >= 0 && column < this.columns && row >= 0 && row < this.rows && this.lit[row * this.columns + column] !== 0; }
        set(column, row) { if (column >= 0 && column < this.columns && row >= 0 && row < this.rows) this.lit[row * this.columns + column] = 1; }
        fill(firstColumn, endColumn, firstRow, endRow) {
            for (let row = firstRow; row < endRow; row++) for (let column = firstColumn; column < endColumn; column++) this.set(column, row);
        }
    }

    /**
     * Where a `patternWidth` × `patternHeight` pattern sits in a field: at a whole multiple of its size (Appendix B),
     * squeezed where the field is a little short of it; centred across with any spare column to the right, and raised
     * to put its baseline at 20% of the field's height. A DRCS buffer (descent < 0) is laid from the field's origin.
     */
    const placePattern = (patternWidth, patternHeight, descent, field) => {
        const fit = (fieldCells, patternCells) => (fieldCells >= patternCells
            ? { scale: Math.floor(fieldCells / patternCells), cells: Math.floor(fieldCells / patternCells) * patternCells }
            : { scale: 1, cells: fieldCells });
        const across = fit(field.nominalColumns, patternWidth), up = fit(field.nominalRows, patternHeight);
        const place = { columns: across.cells, rows: up.cells, firstColumn: 0, firstRow: 0, scaleAcross: across.scale, scaleUp: up.scale };
        if (descent < 0) return place;
        place.firstColumn = Math.floor((field.nominalColumns - place.columns) / 2);
        if (place.rows === place.scaleUp * patternHeight) {
            const baseline = Math.round(BASELINE_FRACTION * field.up.extent);   // extent is never negative
            place.firstRow = Math.min(Math.max(baseline - place.scaleUp * descent, 0), field.nominalRows - place.rows);
        }
        return place;
    };

    /** Lay a pattern into the image at `place`, nearest-neighbour; `lit(column, rowFromTop)`. */
    const layPattern = (image, place, width, height, lit) => {
        if (place.columns <= 0 || place.rows <= 0 || width <= 0 || height <= 0) return;
        for (let row = 0; row < place.rows; row++) {
            const sourceRow = Math.min(height - 1, Math.floor((place.rows - 1 - row) * height / place.rows));
            for (let column = 0; column < place.columns; column++) {
                const sourceColumn = Math.min(width - 1, Math.floor(column * width / place.columns));
                if (lit(sourceColumn, sourceRow)) image.set(place.firstColumn + column, place.firstRow + row);
            }
        }
    };

    const facePattern = (face, codePoint) => {
        const index = GLYPH_INDEX.get(codePoint);
        if (index === undefined) return null;
        return face[3].slice(index * face[2], (index + 1) * face[2]);
    };
    /** The box drawn for a character the face has no pattern for: the capital H's extent outlined. */
    const replacementPatterns = new Map();
    const replacementPattern = (face) => {
        if (replacementPatterns.has(face)) return replacementPatterns.get(face);
        const [, width, height] = face, capital = facePattern(face, 0x48);
        let top = height, bottom = -1, spread = 0;
        for (let row = 0; capital && row < height; row++) {
            if (capital[row]) { top = Math.min(top, row); bottom = Math.max(bottom, row); spread |= capital[row]; }
        }
        if (bottom < 0) { top = 0; bottom = height - 1; spread = (1 << width) - 1; }
        let left = 0, right = 0;
        for (let column = 0; column < width; column++) {
            const bit = 1 << (width - 1 - column);
            if (spread & bit) { if (!left) left = bit; right = bit; }
        }
        const span = right === 0 ? 0 : ((left << 1) - right);
        const rows = new Array(height).fill(0);
        for (let row = top; row <= bottom; row++) rows[row] = (row === top || row === bottom) ? span : (left | right);
        replacementPatterns.set(face, rows);
        return rows;
    };
    /**
     * How far into its field a proportionally spaced character's ink starts: the columns its pattern leaves blank
     * before the ink, where the reference receiver drew it (decode-orc PR #328). Zero for a character with no ink.
     */
    /**
     * Where a character's ink lies across its field, in reference pixels as it is drawn: [first column, last column,
     * the face's pixel width] — in the decoder font when one is chosen (laid from the field's edge), else in the
     * receivers' face (centred) — or null for a character with no ink.
     */
    const inkExtent = (codePoint, field, decoderFont = null) => {
        const columns = Math.max(1, referencePixels(field[0])), rows = Math.max(1, referencePixels(field[1]));
        const choice = decoderFont ? chooseDecoderFace(decoderFont, codePoint, columns, rows) : null;
        const face = choice ? null : chooseFace(256, columns, rows);
        const width = choice ? choice.face.w : face[1], pattern = choice ? choice.rows : facePattern(face, codePoint);
        if (!pattern) return null;
        let firstLit = width, lastLit = -1;
        for (const bits of pattern) {
            for (let column = 0; column < width; column++) {
                if ((bits >> (width - 1 - column)) & 1) { firstLit = Math.min(firstLit, column); lastLit = Math.max(lastLit, column); }
            }
        }
        if (lastLit < 0) return null;
        const scale = choice ? Math.max(1, Math.floor(choice.scaleX)) : (columns >= width ? Math.floor(columns / width) : 1);
        const firstColumn = !choice && columns >= width ? Math.floor((columns - scale * width) / 2) : 0;
        return [firstColumn + firstLit * scale, firstColumn + (lastLit + 1) * scale - 1, scale];
    };
    const layRows = (image, place, face, rows) => layPattern(image, place, face[1], face[2], (column, row) => (rows[row] >> (face[1] - 1 - column)) & 1);
    const layFacePattern = (image, face, place, codePoint) => {
        let rows = facePattern(face, codePoint);
        for (const candidate of glyphCandidates(codePoint)) {
            if (rows) break;
            rows = facePattern(face, candidate);
        }
        if (!rows) return false;
        layRows(image, place, face, rows);
        return true;
    };
    const layOrBox = (image, face, place, codePoint) => {
        if (!layFacePattern(image, face, place, codePoint)) layRows(image, place, face, replacementPattern(face));
    };
    /** Marks with no letter: the first in its spacing form, any others laid over it (Table 26). */
    const laySpacingMarks = (image, face, place, marks) => {
        marks.forEach((mark, index) => {
            const forms = MARK_FORMS.get(mark);
            layOrBox(image, face, place, !forms ? mark : (index === 0 && forms.spacing ? forms.spacing : forms.overlay));
        });
    };

    /** Draw one of Table 25's field graphics edge to edge of the field, `weight` cells across and `weightUp` up. */
    const layFieldGraphic = (image, graphic, field, weight, weightUp) => {
        const width = field.across.extent, height = field.up.extent;
        if (!(width > 0) || !(height > 0) || image.columns <= 0 || image.rows <= 0) return;
        const horizontal = () => {
            const middle = height / 2;
            image.fill(0, image.columns, field.up.cellsWithin(middle - weightUp / 2), field.up.cellsWithin(middle + weightUp / 2));
        };
        const vertical = () => {
            const middle = width / 2;
            image.fill(field.across.cellsWithin(middle - weight / 2), field.across.cellsWithin(middle + weight / 2), 0, image.rows);
        };
        const diagonal = (reverse) => {
            const touch = 10 * FIELD_EDGE_SLACK;
            for (let row = 0; row < image.rows; row++) {
                const low = Math.min(Math.max(field.up.centre(row) - 0.5, 0), height);
                const high = Math.min(Math.max(field.up.centre(row) + 0.5, 0), height);
                const from = reverse ? width - high * width / height : low * width / height;
                const to = reverse ? width - low * width / height : high * width / height;
                const first = Math.min(Math.max(field.across.cellsWithin(from), 0), image.columns - 1);
                const last = Math.min(Math.max(Math.max(field.across.cellsWithin(Math.max(from, to - touch)), first + weight - 1), 0), image.columns - 1);
                image.fill(first, last + 1, row, row + 1);
            }
        };
        const triangle = (reverse) => {
            for (let row = 0; row < image.rows; row++) {
                const rise = field.up.centre(row);
                for (let column = 0; column < image.columns; column++) {
                    const run = field.across.centre(column), edge = reverse ? width - run : run;
                    if (rise * width <= edge * height) image.set(column, row);
                }
            }
        };
        if (graphic === 'horizontal') horizontal();
        else if (graphic === 'vertical') vertical();
        else if (graphic === 'cross') { horizontal(); vertical(); }
        else if (graphic === 'diagonal') diagonal(false);
        else if (graphic === 'reverseDiagonal') diagonal(true);
        else if (graphic === 'filledDiagonal') triangle(false);
        else if (graphic === 'filledReverseDiagonal') triangle(true);
    };

    const sameCharacterField = (a, b) => Math.abs(a.origin[0] - b.origin[0]) < 1e-6 && Math.abs(a.origin[1] - b.origin[1]) < 1e-6
        && Math.abs(a.size[0] - b.size[0]) < 1e-6 && Math.abs(a.size[1] - b.size[1]) < 1e-6 && a.rotation === b.rotation;

    const resolveDecoderFont = (font) => {
        if (!font) return null;
        if (typeof font === 'object') return font;
        return loadDecoderFonts()[font] || null;
    };

    const GLYPH_STAND_INS = {
        0x27: [0x2019], 0x60: [0x2018], 0x2019: [0x27], 0x2018: [0x60], 0x2015: [0x2014, 0x2D],
        0x2014: [0x2015, 0x2D], 0x2500: [0x2014, 0x2D], 0x2502: [0x7C], 0xA4: [0x24]
    };

    const glyphCandidates = (codePoint) => {
        const candidates = [codePoint, ...(GLYPH_STAND_INS[codePoint] || [])];
        const base = String.fromCodePoint(codePoint).normalize('NFD').codePointAt(0);
        if (base !== codePoint) candidates.push(base);
        return candidates;
    };

    const chooseDecoderFace = (fontSet, codePoint, cellColumns, cellRows) => {
        for (const candidate of glyphCandidates(codePoint)) {
            const faces = fontSet.faces.filter((face) => face.glyphs[candidate]);
            if (!faces.length) continue;
            let best = null;
            for (const face of faces) {
                if (face.w > cellColumns || face.h > cellRows) continue;
                const scaleX = Math.floor(cellColumns / face.w), scaleY = Math.floor(cellRows / face.h);
                const coverage = face.w * scaleX * face.h * scaleY;
                if (!best || coverage > best.coverage || (coverage === best.coverage && face.w * face.h > best.face.w * best.face.h)) {
                    best = { face, scaleX, scaleY, coverage };
                }
            }
            if (!best) {
                const smallest = faces.reduce((a, b) => (a.w * a.h <= b.w * b.h ? a : b));
                best = { face: smallest, scaleX: cellColumns / smallest.w, scaleY: cellRows / smallest.h };
            }
            return { ...best, rows: best.face.glyphs[candidate] };
        }
        return null;
    };

    class Rasteriser {
        constructor(surface, gridWidth, gridHeight, unitSquare = false, decoderFont = null) {
            this.surface = surface;
            this.decoderFont = decoderFont;
            this.columnsPerUnit = gridWidth;
            this.rowsPerUnit = unitSquare ? gridHeight : gridHeight / DISPLAY_HEIGHT;
            this.traced = null;          // while tracing a fill outline: { c0, r0, w, h, cells }
        }

        toCells(point) { return [point[0] * this.columnsPerUnit, point[1] * this.rowsPerUnit]; }

        /** Move what lies in the area by `displacement` (unit space), filling what it leaves with `fill` (null: black). */
        scrollArea(origin, size, displacement, fill) {
            const surface = this.surface, empty = fill === null || fill === undefined ? -1 : fill;
            const c0 = Math.max(0, Math.round(origin[0] * this.columnsPerUnit)), r0 = Math.max(0, Math.round(origin[1] * this.rowsPerUnit));
            const c1 = Math.min(surface.w, Math.round((origin[0] + size[0]) * this.columnsPerUnit));
            const r1 = Math.min(surface.h, Math.round((origin[1] + size[1]) * this.rowsPerUnit));
            const dc = Math.round(displacement[0] * this.columnsPerUnit), dr = Math.round(displacement[1] * this.rowsPerUnit);
            if (c1 <= c0 || r1 <= r0 || (!dc && !dr)) return;
            const copy = new Int32Array((c1 - c0) * (r1 - r0));
            for (let row = r0; row < r1; row++) for (let column = c0; column < c1; column++) copy[(row - r0) * (c1 - c0) + column - c0] = surface.cells[row * surface.w + column];
            for (let row = r0; row < r1; row++) {
                for (let column = c0; column < c1; column++) {
                    const fromRow = row - dr, fromColumn = column - dc;
                    surface.cells[row * surface.w + column] = fromRow >= r0 && fromRow < r1 && fromColumn >= c0 && fromColumn < c1
                        ? copy[(fromRow - r0) * (c1 - c0) + fromColumn - c0] : empty;
                }
            }
        }

        sizeToCells(size) { return [size[0] * this.columnsPerUnit, size[1] * this.rowsPerUnit]; }

        block(anchorColumn, anchorRow, pelSize, ink) {
            const lastColumn = anchorColumn + pelSpan(pelSize[0]) - 1, lastRow = anchorRow + pelSpan(pelSize[1]) - 1;
            const traced = this.traced;
            for (let row = anchorRow; row <= lastRow; row++) {
                for (let column = anchorColumn; column <= lastColumn; column++) {
                    if (traced) {
                        if (column >= traced.c0 && column < traced.c0 + traced.w && row >= traced.r0 && row < traced.r0 + traced.h)
                            traced.cells[(row - traced.r0) * traced.w + (column - traced.c0)] = 1;
                        continue;
                    }
                    this.surface.put(column, row, ink);
                }
            }
        }

        stampCells(where, pelSize, ink) {
            this.block(pelAnchor(where[0], pelSize[0]), pelAnchor(where[1], pelSize[1]), pelSize, ink);
        }

        stamp(point, pel, ink) { this.stampCells(this.toCells(point), this.sizeToCells(pel), ink); }

        /** Bresenham line of pel-sized blocks between two points in cell units. */
        sweep(from, to, pelSize, ink) {
            let fromColumn = pelAnchor(from[0], pelSize[0]), fromRow = pelAnchor(from[1], pelSize[1]);
            let toColumn = pelAnchor(to[0], pelSize[0]), toRow = pelAnchor(to[1], pelSize[1]);
            // Walk from the upper end, so a half-pixel tie lights the upper cell whichever end the line started from
            if (fromRow < toRow) [fromColumn, fromRow, toColumn, toRow] = [toColumn, toRow, fromColumn, fromRow];
            const columnDistance = Math.abs(toColumn - fromColumn), rowDistance = Math.abs(toRow - fromRow);
            const columnStep = toColumn >= fromColumn ? 1 : -1, rowStep = toRow >= fromRow ? 1 : -1;
            let column = fromColumn, row = fromRow, error = columnDistance - rowDistance;
            for (; ;) {
                this.block(column, row, pelSize, ink);
                if (column === toColumn && row === toRow) return;
                const doubledError = 2 * error;
                if (doubledError > -rowDistance) { error -= rowDistance; column += columnStep; }
                if (doubledError < columnDistance) { error += columnDistance; row += rowStep; }
            }
        }

        stroke(points, pel, texture, ink, closed = false, gaps = null, vertices = true) {
            if (!points.length) return;
            if (points.length === 1) { this.stamp(points[0], pel, ink); return; }
            const pelSize = this.sizeToCells(pel), [onSegments, period] = LINE_TEXTURES[texture];
            let phase = 0.0;
            const segmentCount = closed ? points.length : points.length - 1;
            for (let i = 0; i < segmentCount; i++) {
                const from = this.toCells(points[i]), to = this.toCells(points[(i + 1) % points.length]);
                const run = to[0] - from[0], rise = to[1] - from[1], length = hypot(run, rise);
                let stepLength = 0.0;                                     // length of one pel step along the line
                if (length > 0) {
                    const unitX = run / length, unitY = rise / length;
                    stepLength = Infinity;
                    if (Math.abs(unitX) > 1e-9) stepLength = Math.min(stepLength, pelSize[0] / Math.abs(unitX));
                    if (Math.abs(unitY) > 1e-9) stepLength = Math.min(stepLength, pelSize[1] / Math.abs(unitY));
                    if (!Number.isFinite(stepLength)) stepLength = 0.0;
                }
                if (texture === 0 || !(stepLength > 0)) { this.sweep(from, to, pelSize, ink); continue; }
                // Colour mode 2 draws a texture's gaps in the background colour
                if (gaps !== null) this.sweep(from, to, pelSize, gaps);
                if (vertices) {
                    // A straight line's pattern is registered to the screen, as the TTX 650 lays it: each cell of the line
                    // is lit by the pattern at its column (its row on a steep line); both ends are always drawn
                    const x0 = Math.floor(from[0]), y0 = Math.floor(from[1]), x1 = Math.floor(to[0]), y1 = Math.floor(to[1]);
                    const steep = Math.abs(y1 - y0) > Math.abs(x1 - x0);
                    const pelCells = steep ? pelSpan(pelSize[1]) : pelSpan(pelSize[0]);
                    for (const [x, y] of receiverLineCells(x0, y0, x1, y1)) {
                        if (linePatternLit(texture, pelCells, steep ? y : x)) this.stampCells([x, y], pelSize, ink);
                    }
                    this.stampCells(from, pelSize, ink);
                    this.stampCells(to, pelSize, ink);
                    continue;
                }
                const pointAtStep = (steps) => {
                    const fraction = Math.min(Math.max(steps * stepLength / length, 0.0), 1.0);
                    return [from[0] + run * fraction, from[1] + rise * fraction];
                };
                const entry = phase, exit = entry + length / stepLength;
                for (let periodIndex = Math.floor(entry / period); periodIndex <= Math.floor(exit / period); periodIndex++) {
                    for (const [segmentStart, segmentEnd] of onSegments) {
                        const dashStart = Math.max(periodIndex * period + segmentStart, entry);
                        const dashEnd = Math.min(periodIndex * period + segmentEnd, exit);
                        if (dashEnd >= dashStart) this.sweep(pointAtStep(dashStart - entry), pointAtStep(dashEnd - entry), pelSize, ink);
                    }
                }
                if (i === 0) this.stampCells(from, pelSize, ink);               // a flattened curve: only its ends
                if (i + 1 === segmentCount) this.stampCells(to, pelSize, ink);
                phase = exit;
            }
        }

        fill(points, pel, pattern, maskSize, mask, ink, gaps = null) {
            if (points.length < 2) { if (points.length) this.stamp(points[0], pel, ink); return; }
            const pelSize = this.sizeToCells(pel);
            const cellPoints = points.map((point) => this.toCells(point));
            const xs = cellPoints.map((point) => point[0]), ys = cellPoints.map((point) => point[1]);
            const left = Math.min(...xs) + Math.min(0.0, pelSize[0]) - 2, right = Math.max(...xs) + Math.max(0.0, pelSize[0]) + 2;
            const bottom = Math.min(...ys) + Math.min(0.0, pelSize[1]) - 2, top = Math.max(...ys) + Math.max(0.0, pelSize[1]) + 2;
            const screenWidth = this.surface.w, screenHeight = this.surface.h;
            const clampColumn = (value) => Math.min(Math.max(Math.floor(value), -screenWidth), 2 * screenWidth);
            const clampRow = (value) => Math.min(Math.max(Math.floor(value), -screenHeight), 2 * screenHeight);
            const firstColumn = clampColumn(left), firstRow = clampRow(bottom);
            const width = clampColumn(Math.ceil(right)) - firstColumn + 1, height = clampRow(Math.ceil(top)) - firstRow + 1;
            if (width <= 0 || height <= 0) return;
            const cellCount = width * height;

            // 1. trace the outline into a scratch grid
            const outline = new Uint8Array(cellCount);
            this.traced = { c0: firstColumn, r0: firstRow, w: width, h: height, cells: outline };
            this.stroke(points, pel, 0, ink, true);
            this.traced = null;

            // 2. the figure is the outline plus every cell whose lower-left corner lies inside the path by the
            // odd-even rule, as the TTX 650 fills; a one-cell gap inside the figure stays open (decode-orc PR #328)
            const inFigure = Uint8Array.from(outline), vertexCount = cellPoints.length;
            for (let row = firstRow; row < firstRow + height; row++) {
                const corner = row, crossings = [];
                for (let i = 0; i < vertexCount; i++) {
                    const a = cellPoints[i], b = cellPoints[(i + 1) % vertexCount];
                    if ((a[1] <= corner && b[1] > corner) || (b[1] <= corner && a[1] > corner))
                        crossings.push(a[0] + (corner - a[1]) / (b[1] - a[1]) * (b[0] - a[0]));
                }
                crossings.sort((p, q) => p - q);
                const rowBase = (row - firstRow) * width - firstColumn;
                for (let i = 0; i + 1 < crossings.length; i += 2) {
                    const spanStart = Math.max(firstColumn, Math.ceil(crossings[i]));
                    const spanEnd = Math.min(firstColumn + width - 1, Math.floor(crossings[i + 1]));
                    for (let column = spanStart; column <= spanEnd; column++) inFigure[rowBase + column] = 1;
                }
            }

            // 3. paint the figure (subject to the fill pattern; in colour mode 2 its gaps take the background)
            for (let row = Math.max(firstRow, 0); row < Math.min(firstRow + height, screenHeight); row++) {
                const rowBase = (row - firstRow) * width;
                for (let column = Math.max(firstColumn, 0); column < Math.min(firstColumn + width, screenWidth); column++) {
                    if (!inFigure[rowBase + column - firstColumn]) continue;
                    if (pattern && !patternCovers(pattern, pel, maskSize, mask,
                        (column + 0.5) / this.columnsPerUnit, (row + 0.5) / this.rowsPerUnit)) {
                        if (gaps !== null) this.surface.cells[row * screenWidth + column] = gaps;
                        continue;
                    }
                    this.surface.cells[row * screenWidth + column] = ink;
                }
            }
        }

        /** Stroke a traced cell path (an arc), the texture counted along it; ends always drawn. */
        strokeCells(path, pel, texture, ink, gaps = null) {
            const pelSize = this.sizeToCells(pel), pelCells = pelSpan(pelSize[0]);
            path.forEach((cell, index) => {
                const lit = texture === 0 || index === 0 || index + 1 === path.length || linePatternLit(texture, pelCells, index);
                if (lit) this.stampCells(cell, pelSize, ink);
                else if (gaps !== null) this.stampCells(cell, pelSize, gaps);
            });
        }

        /** Fill a traced cell outline: each row from its leftmost to rightmost outline cell, widened by the pel. */
        fillCells(outline, pel, pattern, maskSize, mask, ink, gaps = null) {
            if (!outline.length) return;
            const pelSize = this.sizeToCells(pel), pelColumns = pelSpan(pelSize[0]), pelRows = pelSpan(pelSize[1]);
            const screenWidth = this.surface.w, screenHeight = this.surface.h;
            let lowest = Infinity, highest = -Infinity;
            for (const [, row] of outline) { lowest = Math.min(lowest, row); highest = Math.max(highest, row); }
            const firstRow = Math.max(lowest, -screenHeight), lastRow = Math.min(highest, 2 * screenHeight);
            if (firstRow > lastRow) return;
            const leftOf = new Array(lastRow - firstRow + 1).fill(Infinity), rightOf = new Array(lastRow - firstRow + 1).fill(-Infinity);
            for (const [column, row] of outline) {
                if (row < firstRow || row > lastRow) continue;
                leftOf[row - firstRow] = Math.min(leftOf[row - firstRow], column);
                rightOf[row - firstRow] = Math.max(rightOf[row - firstRow], column);
            }
            const pelDown = pelSize[1] < 0;
            const firstFilled = pelDown ? firstRow - (pelRows - 1) : firstRow, lastFilled = pelDown ? lastRow : lastRow + (pelRows - 1);
            for (let row = Math.max(firstFilled, 0); row <= Math.min(lastFilled, screenHeight - 1); row++) {
                let left = Infinity, right = -Infinity;
                for (let reach = 0; reach < pelRows; reach++) {
                    const from = pelDown ? row + reach : row - reach;
                    if (from < firstRow || from > lastRow || leftOf[from - firstRow] > rightOf[from - firstRow]) continue;
                    left = Math.min(left, leftOf[from - firstRow]);
                    right = Math.max(right, rightOf[from - firstRow]);
                }
                if (left > right) continue;
                if (pelSize[0] < 0) left -= pelColumns - 1; else right += pelColumns - 1;
                for (let column = Math.max(left, 0); column <= Math.min(right, screenWidth - 1); column++) {
                    if (pattern && !patternCovers(pattern, pel, maskSize, mask,
                        (column + 0.5) / this.columnsPerUnit, (row + 0.5) / this.rowsPerUnit)) {
                        if (gaps !== null) this.surface.put(column, row, gaps);
                        continue;
                    }
                    this.surface.put(column, row, ink);
                }
            }
        }

        fillRectCells(left, bottom, width, height, ink) {
            if (width <= 0 || height <= 0) return;
            const firstColumn = Math.floor(left), lastColumn = Math.max(firstColumn, Math.ceil(left + width) - 1);
            const firstRow = Math.floor(bottom), lastRow = Math.max(firstRow, Math.ceil(bottom + height) - 1);
            for (let row = firstRow; row <= lastRow; row++) {
                for (let column = firstColumn; column <= lastColumn; column++) this.surface.put(column, row, ink);
            }
        }

        /**
         * A character field on the surface, in the field's own frame (decode-orc PR #328): `across` runs along the
         * character's width and `up` along its height, onto whichever surface axes the rotation turns them. Its cells
         * are the ones its edges truncate to, so a line of fields tiles the row with no gaps or overlaps.
         */
        characterField(prim) {
            const [originColumn, originRow] = this.toCells(prim.origin);
            const width = Math.abs(prim.size[0]), height = Math.abs(prim.size[1]);
            const perColumn = this.columnsPerUnit, perRow = this.rowsPerUnit;
            let across, up, acrossIsColumns;
            switch (prim.rotation) {
                case 1: across = new FieldAxis(originRow, width * perRow, 1); up = new FieldAxis(originColumn, height * perColumn, -1); acrossIsColumns = false; break;
                case 2: across = new FieldAxis(originColumn, width * perColumn, -1); up = new FieldAxis(originRow, height * perRow, -1); acrossIsColumns = true; break;
                case 3: across = new FieldAxis(originRow, width * perRow, -1); up = new FieldAxis(originColumn, height * perColumn, 1); acrossIsColumns = false; break;
                default: across = new FieldAxis(originColumn, width * perColumn, 1); up = new FieldAxis(originRow, height * perRow, 1); acrossIsColumns = true;
            }
            const field = {
                across, up, acrossIsColumns,
                acrossCellsPerUnit: acrossIsColumns ? perColumn : perRow, upCellsPerUnit: acrossIsColumns ? perRow : perColumn,
                columns: across.cells(), rows: up.cells(),
                nominalColumns: Math.max(1, truncatedCell(across.extent)), nominalRows: Math.max(1, truncatedCell(up.extent)),
                surfaceCell(column, row) {
                    const along = across.surface(column), rising = up.surface(row);
                    return acrossIsColumns ? [along, rising] : [rising, along];
                }
            };
            field.empty = field.columns <= 0 || field.rows <= 0;
            return field;
        }

        /** The surface cells a field covers, as a rectangle. */
        fieldRect(field) {
            const [firstColumn, firstRow] = field.surfaceCell(0, 0), [lastColumn, lastRow] = field.surfaceCell(field.columns - 1, field.rows - 1);
            return {
                column: Math.min(firstColumn, lastColumn), row: Math.min(firstRow, lastRow),
                columns: Math.abs(lastColumn - firstColumn) + 1, rows: Math.abs(lastRow - firstRow) + 1
            };
        }

        cellsOf(rect) {
            const { w, h, cells } = this.surface, out = new Int32Array(rect.columns * rect.rows);
            for (let row = 0; row < rect.rows; row++) {
                for (let column = 0; column < rect.columns; column++) {
                    const x = rect.column + column, y = rect.row + row;
                    out[row * rect.columns + column] = (x >= 0 && x < w && y >= 0 && y < h) ? cells[y * w + x] : -2;
                }
            }
            return out;
        }

        stillHolds(rect, saved) {
            const now = this.cellsOf(rect);
            return now.length === saved.length && now.every((value, index) => value === saved[index]);
        }

        putBack(rect, saved) {
            for (let row = 0; row < rect.rows; row++) {
                for (let column = 0; column < rect.columns; column++) {
                    const value = saved[row * rect.columns + column];
                    if (value !== -2) this.surface.cells[(rect.row + row) * this.surface.w + rect.column + column] = value;
                }
            }
        }

        /** A mosaic's six elements dividing the field's own cells; separated mode (underline) shrinks each by the pel. */
        mosaicImage(prim, field) {
            const image = new FieldImage(field.columns, field.rows), code = prim.char;
            const sixBits = (code & 0x20 || code === 0x5F) ? ((code & 0x1F) | ((code >> 1) & 0x20)) : 0;
            const splitAcross = field.across.cellsWithin(field.across.extent / 2);
            const splitUp = [0, field.up.cellsWithin(field.up.extent / 3), field.up.cellsWithin(2 * field.up.extent / 3), field.rows];
            const shrinkAcross = prim.underlined ? pelSpan(prim.pel[0] * field.acrossCellsPerUnit) : 0;
            const shrinkUp = prim.underlined ? pelSpan(prim.pel[1] * field.upCellsPerUnit) : 0;
            for (let element = 0; element < 6; element++) {
                if (!(sixBits & (1 << element))) continue;
                const right = element % 2 !== 0, band = 2 - Math.floor(element / 2);
                const firstColumn = right ? splitAcross : 0, endColumn = right ? field.columns : splitAcross;
                const firstRow = splitUp[band], endRow = splitUp[band + 1];
                image.fill(firstColumn, Math.max(firstColumn, endColumn - shrinkAcross), firstRow, Math.max(firstRow, endRow - shrinkUp));
            }
            return image;
        }

        /** Too small to present: one reference pixel at the field's origin, as the TTX 650 draws it. */
        static characterTooSmall(prim, drcs) {
            const columns = referencePixels(prim.size[0]), rows = referencePixels(prim.size[1]);
            if (prim.rep === 'P' || prim.rep === 'S') {
                if (prim.char === 0x20 || (prim.rep === 'S' && isNonSpacingAccent(prim.char))) return false;
                return columns < SMALLEST_FIELD_COLUMNS || rows < SMALLEST_FIELD_ROWS;
            }
            if (prim.rep === 'D') {
                const glyph = drcs ? drcs.get(prim.char) : null;
                return !!glyph && (columns < glyph.w || rows < glyph.h);
            }
            return false;
        }

        /**
         * Deposit an image into its field in the character's attributes: a negative dx/dy reflects the pattern in place,
         * reverse video swaps shape and surround, and the underline (dy of the logical pel, at least a cell) runs along
         * the field's origin edge, turned with the character.
         */
        depositFieldImage(field, image, prim, underline, ink, background) {
            const mirrorAcross = prim.size[0] < 0, mirrorUp = prim.size[1] < 0;
            const underlineRows = underline ? pelSpan(prim.pel[1] * field.upCellsPerUnit) : 0;
            const landing = (axis, cells, limit) => {
                const base = axis.surface(0);
                return axis.direction > 0 ? [Math.max(0, -base), Math.min(cells - 1, limit - 1 - base)]
                    : [Math.max(0, base - (limit - 1)), Math.min(cells - 1, base)];
            };
            const acrossLimit = field.acrossIsColumns ? this.surface.w : this.surface.h;
            const upLimit = field.acrossIsColumns ? this.surface.h : this.surface.w;
            const [firstColumn, lastColumn] = landing(field.across, field.columns, acrossLimit);
            const [firstRow, lastRow] = landing(field.up, field.rows, upLimit);
            for (let row = firstRow; row <= lastRow; row++) {
                for (let column = firstColumn; column <= lastColumn; column++) {
                    const lit = row < underlineRows || image.at(mirrorAcross ? field.columns - 1 - column : column, mirrorUp ? field.rows - 1 - row : row);
                    const pen = prim.reverse ? (lit ? background : ink) : (lit ? ink : background);
                    if (pen === null || pen === undefined) continue;
                    const [surfaceColumn, surfaceRow] = field.surfaceCell(column, row);
                    this.surface.put(surfaceColumn, surfaceRow, pen);
                }
            }
        }

        /** A letter from the optional decoder font, at whole multiples, centred vertically as before. */
        decoderImage(field, codePoint) {
            const choice = chooseDecoderFace(this.decoderFont, codePoint, field.nominalColumns, field.nominalRows);
            if (!choice) return null;
            const { face, rows: glyph, scaleX, scaleY } = choice, image = new FieldImage(field.columns, field.rows);
            const top = Math.ceil((field.nominalRows - face.h * scaleY) / 2);
            for (let fromTop = 0; fromTop < field.nominalRows; fromTop++) {
                const faceRow = Math.floor((fromTop - top) / scaleY);
                if (faceRow < 0 || faceRow >= face.h) continue;
                for (let column = 0; column < field.nominalColumns; column++) {
                    const faceColumn = Math.floor(column / scaleX);
                    if (faceColumn < face.w && ((glyph[faceRow] >> (face.w - 1 - faceColumn)) & 1)) image.set(column, field.nominalRows - 1 - fromTop);
                }
            }
            return image;
        }

        isUnitSquare() { return Math.abs(this.rowsPerUnit - this.surface.h) < 1e-9; }

        /**
         * Draw a character into its field (decode-orc PR #328): the receivers' face for the field, laid at a whole
         * multiple and placed on the baseline; mosaics tiling the field; DRCS from the origin; Table 25's line graphics
         * from the field itself; and accents (sent before their letter, without advancing) composed onto the letter.
         */
        depositCharacter(prim, drcs, ink, background) {
            const field = this.characterField(prim), rect = field.empty ? null : this.fieldRect(field);
            const mark = prim.rep === 'S' && isNonSpacingAccent(prim.char);
            const takesMarks = (prim.rep === 'P' || prim.rep === 'S') && !mark;
            let marks = [], before = null, takenBack = false;
            if (this.pendingMarks) {
                const pending = this.pendingMarks;
                this.pendingMarks = null;
                if ((mark || takesMarks) && sameCharacterField(pending.marks[pending.marks.length - 1], prim) && this.stillHolds(pending.rect, pending.after)) {
                    marks = pending.marks;
                    // The field goes back to what it held before the marks, so the letter is drawn once, composed —
                    // but only within the instant the marks were drawn in
                    if (prim.t === pending.t) { this.putBack(pending.rect, pending.before); before = pending.before; takenBack = true; }
                }
            }
            if (field.empty) return;
            if (mark && !takenBack) before = this.cellsOf(rect);

            const face = chooseFace(!this.isUnitSquare() ? this.surface.w : 256, field.nominalColumns, field.nominalRows);
            const place = placePattern(face[1], face[2], face[4], field);
            const unicodeOf = (p) => (p.rep === 'P' ? ((p.char >= 0x20 && p.char < 0x7F) ? p.char : 0x20) : FONT.SUPPLEMENTARY.codePointAt(p.char - 0x20));
            const markCodes = (list) => list.map(unicodeOf);
            let image = new FieldImage(field.columns, field.rows), underline = !!prim.underlined;

            const layLetter = (withMarks) => {
                const graphic = prim.rep === 'S' ? FIELD_GRAPHICS[prim.char] : undefined;
                let base = unicodeOf(prim);
                if (!graphic && base === 0x20 && withMarks.length) { laySpacingMarks(image, face, place, withMarks); return; }
                const overlays = [];
                for (const each of withMarks) {
                    const composed = graphic ? 0 : (COMPOSED.get(base * 0x110000 + each) || 0);
                    if (composed) base = composed;
                    else { const forms = MARK_FORMS.get(each); overlays.push(forms ? forms.overlay : each); }
                }
                if (graphic) layFieldGraphic(image, graphic, field, place.scaleAcross, place.scaleUp);
                else if (this.decoderFont && !withMarks.length) {
                    const decoded = this.decoderImage(field, base);
                    if (decoded) image = decoded; else layOrBox(image, face, place, base);
                } else layOrBox(image, face, place, base);
                for (const overlay of overlays) layOrBox(image, face, place, overlay);
            };

            if (prim.rep === 'M') {
                image = this.mosaicImage(prim, field);
                underline = false;                                          // "Mosaic characters are not underlined"
            } else if (prim.rep === 'D') {
                const glyph = drcs ? drcs.get(prim.char) : null;
                // The whole buffer, one element per pixel of the field it was defined in; element row 0 is the bottom
                if (glyph) layPattern(image, placePattern(glyph.w, glyph.h, -1, field), glyph.w, glyph.h,
                    (column, fromTop) => glyph.el[(glyph.h - 1 - fromTop) * glyph.w + column]);
            } else if (mark) {
                marks = marks.concat([prim]);
                laySpacingMarks(image, face, place, markCodes(marks));
            } else if (marks.length && !takenBack) {
                layLetter([]);
                laySpacingMarks(image, face, place, markCodes(marks));
            } else layLetter(markCodes(marks));

            if (!mark && Rasteriser.characterTooSmall(prim, drcs)) {
                image = new FieldImage(field.columns, field.rows);
                const referencePixel = Math.max(1, Math.round(this.columnsPerUnit / 256));
                image.fill(0, referencePixel, 0, referencePixel);
            }
            this.depositFieldImage(field, image, prim, underline, ink, background);
            if (mark) this.pendingMarks = { marks, rect, before, after: this.cellsOf(rect), t: prim.t };
        }

        /** INCREMENTAL POINT: lay a run of pixel colors across the field, row by row from the top. */
        colorRun(origin, size, pel, inks) {
            if (!inks.length) return;
            const left = Math.min(origin[0], origin[0] + size[0]), bottom = Math.min(origin[1], origin[1] + size[1]);
            const fieldWidth = Math.abs(size[0]), top = bottom + Math.abs(size[1]);
            const pixelWidth = Math.abs(pel[0]) > 1e-9 ? Math.abs(pel[0]) : 1.0 / this.columnsPerUnit;
            const pixelHeight = Math.abs(pel[1]) > 1e-9 ? Math.abs(pel[1]) : 1.0 / this.rowsPerUnit;
            const columns = Math.max(1, Math.floor(fieldWidth / pixelWidth));
            for (let i = 0; i < inks.length; i++) {
                const column = i % columns, row = Math.floor(i / columns);
                const x = left + column * pixelWidth, y = top - (row + 1) * pixelHeight;
                if (y + pixelHeight <= bottom) break;
                this.stamp([x, y], [pixelWidth, pixelHeight], inks[i]);
            }
        }
    }

    // An ink describes where a cell's color comes from:
    //   ['c', color]                 a fixed color
    //   ['m', mapAddress]             a color-map entry (recolored when the map changes)
    //   ['d', color, drawAddress]    a direct color that can still blink via its drawing address
    const foregroundInk = (prim) => {
        const ink = prim.caddr >= 0 ? ['m', prim.caddr] : ['d', prim.color, prim.daddr];
        return prim.c1_blink ? ['k', ...ink.slice(0, 2), ...prim.c1_blink] : ink;
    };

    /** pen turns an ink into what goes in a cell (the Player stores ink ids); without it, a color. */
    const drawPrimitive = (rasteriser, prim, page, { definition = false, drcs, pen } = {}) => {
        pen = pen || ((ink) => {
            if (ink[0] === 'm') return page ? page.color_map[pythonMod(ink[1], 16)] : prim.color;
            return ink[1];
        });
        const ink = definition ? prim.color : pen(foregroundInk(prim));
        const background = (prim.mode === 2 && prim.baddr >= 0 && !definition) ? pen(['m', prim.baddr]) : null;
        const gaps = background;                     // colour mode 2: texture and pattern gaps take the background
        const kind = prim.kind;
        if (kind === 'point') {
            if (prim.points.length) rasteriser.stamp(prim.points[0], prim.pel, ink);
        } else if (kind === 'line') {
            rasteriser.stroke(prim.points, prim.pel, prim.line_tex, ink, false, gaps);
        } else if (kind === 'arc' || kind === 'rect' || kind === 'poly') {
            const mask = (prim.pattern >= 4 && page) ? page.masks[prim.pattern - 4] : null;
            const highlightInk = () => (background !== null ? background : pen(['c', BLACK]));
            if (kind === 'arc' && prim.points.length === 3) {
                // An arc through three points is traced cell by cell as the TTX 650 traced it (decode-orc PR #328)
                const traced = arcCells(prim.points.map((point) => rasteriser.toCells(point)));
                if (traced && traced.collinear) { rasteriser.stroke(prim.points, prim.pel, prim.line_tex, ink, false, gaps); return; }
                if (traced) {
                    if (!prim.filled) { rasteriser.strokeCells(traced.path, prim.pel, prim.line_tex, ink, gaps); return; }
                    const outline = traced.circle ? traced.path : traced.path.concat(receiverLineCells(
                        ...traced.path[traced.path.length - 1], ...traced.path[0]));
                    rasteriser.fillCells(outline, prim.pel, definition ? 0 : prim.pattern, prim.mask_size, mask, ink, gaps);
                    // The chord is not part of the arc and is not highlighted (§5.3.3.3)
                    if (prim.highlighted && !definition) rasteriser.strokeCells(traced.path, prim.pel, 0, highlightInk());
                    return;
                }
            }
            let outline;
            if (kind === 'arc') outline = arcToPolyline(prim.points, 0.2 / rasteriser.columnsPerUnit);
            else if (kind === 'rect') {
                const [originX, originY] = prim.origin, farX = originX + prim.size[0], farY = originY + prim.size[1];
                outline = [prim.origin, [farX, originY], [farX, farY], [originX, farY]];
            } else outline = prim.points;
            const closed = kind !== 'arc', vertices = kind !== 'arc';
            if (!prim.filled) { rasteriser.stroke(outline, prim.pel, prim.line_tex, ink, closed, gaps, vertices); return; }
            rasteriser.fill(outline, prim.pel, definition ? 0 : prim.pattern, prim.mask_size, mask, ink, gaps);
            if (prim.highlighted && !definition) rasteriser.stroke(outline, prim.pel, 0, highlightInk(), closed);
        } else if (kind === 'incr') {
            if (definition) { rasteriser.stroke(prim.points, prim.pel, prim.line_tex, ink, false); return; }
            const inks = (prim.incr || []).map((value) => {
                if (prim.mode === 0) {
                    const twoBitGun = (offset) => ((((value >> (3 + offset)) & 1) << 1) | ((value >> offset) & 1)) << 1;
                    return pen(['c', makeColor(twoBitGun(2), twoBitGun(1), twoBitGun(0), false)]);
                }
                return pen(['m', pythonMod(value, 16)]);
            });
            rasteriser.colorRun(prim.origin, prim.size, prim.pel, inks);
        } else if (kind === 'char') {
            rasteriser.depositCharacter(prim, drcs ?? (page ? page.drcs : new Map()), ink, background);
        } else if (kind === 'scroll' && !definition) {
            // What is scrolled in is "nominal black in color modes 0 and 1 and the background color in color mode 2"
            rasteriser.scrollArea(prim.origin, prim.size, prim.points[0], background);
        }
    };

    const THREE_BIT_TO_EIGHT = Array.from({ length: 8 }, (_, level) => Math.floor(level * 255 / 7));
    const colorToRgb = (color) => {
        if (color === null || color === undefined || (color & 512)) return [0, 0, 0];
        return [THREE_BIT_TO_EIGHT[(color >> 3) & 7], THREE_BIT_TO_EIGHT[color & 7], THREE_BIT_TO_EIGHT[(color >> 6) & 7]];
    };

    // * * * Player * * *
    /*
    * Player — the page over time, as on the receiver screen.
    * Primitives appear at their time (drawing speed + WAIT pauses);
    * a clear erases; a color-map change recolors what is already drawn (§5.3.2.5); blink processes (§5.3.2.7, §6.2.8) alternate map entries.
    * Each screen cell holds an ink id; color is resolved per frame.
    */
    class Player {
        constructor(page, [gridWidth, gridHeight] = [256, 200], { font = null } = {}) {
            this.page = page;
            this.decoderFont = resolveDecoderFont(font);
            this.gw = gridWidth;
            this.gh = gridHeight;
            this.events = page.events?.length ? page.events : page.prims.map((prim) => ['p', 0.0, prim]);
            this.end = page.end || 0.0;
            this.hasBlink = this.events.some(([type, , blinks]) => type === 'blink' && blinks.some(Boolean));
            this.reset();
        }

        reset() {
            this.nextEvent = 0;
            this.sweep = null;             // a fill or clear being swept across the screen (receiver pace)
            this.map = [...DEFAULT_MAP];
            this.blink = new Array(16).fill(null);
            this.inks = [['c', BLACK]];
            this.inkIds = new Map([[`c:${BLACK}`, 0]]);
            this.generation = 0;           // bumps whenever cells/map/blink change
            this._newSurface();
        }

        _newSurface() {
            this.surf = new Surface(this.gw, this.gh);
            this.rasteriser = new Rasteriser(this.surf, this.gw, this.gh, false, this.decoderFont);
        }

        /** The id of an ink, registering it the first time it is seen. */
        pen(ink) {
            const key = ink.join(':');
            let id = this.inkIds.get(key);
            if (id === undefined) {
                id = this.inks.length;
                this.inkIds.set(key, id);
                this.inks.push(ink);
            }
            return id;
        }

        /** Run events up to `time` seconds (null/undefined = all). Returns true if anything changed. */
        advance(time) {
            const events = this.events, options = { pen: (ink) => this.pen(ink) }, all = time === null || time === undefined;
            let changed = false;
            if (this.sweep && (all || time >= this.sweep.end)) { this.sweep = null; changed = true; }
            const run = ([type, , payload]) => {
                if (type === 'p') drawPrimitive(this.rasteriser, payload, this.page, options);
                else if (type === 'clear') this._newSurface();
                else if (type === 'map') this.map = payload;
                else if (type === 'blink') this.blink = payload;
            };
            while (this.nextEvent < events.length) {
                const event = events[this.nextEvent], [type, at, payload] = event;
                if (all || at <= time) { this.nextEvent++; this.sweep = null; run(event); changed = true; continue; }
                // At a receiver's pace a fill or a clear is swept onto the screen a row at a time over the time it took
                // (decode-orc PR #328): it is drawn when it starts, and the rows not reached yet keep what was there
                const duration = type === 'clear' ? payload || 0 : type === 'p' ? payload.draw || 0 : 0;
                const rows = type === 'clear' ? [0, DISPLAY_HEIGHT] : type === 'p' && duration > 0 ? paceFillRows(payload) : null;
                if (!this.page.sweep || !rows || duration <= 0 || at - duration > time) break;
                this.nextEvent++;
                const before = new Int32Array(this.surf.cells);
                run(event);
                const scale = this.gh / DISPLAY_HEIGHT;
                this.sweep = {
                    start: at - duration, end: at, before, up: this.page.sweep === 'up',
                    low: Math.max(0, Math.floor(rows[0] * scale)), high: Math.min(this.gh, Math.ceil(rows[1] * scale))
                };
                changed = true;
                break;
            }
            if (this.sweep) { this.sweepTime = time; changed = true; }
            if (changed) this.generation++;
            return changed;
        }

        done() { return this.nextEvent >= this.events.length && !this.sweep; }

        pauses(minimumSeconds = 2) {
            const found = [];
            for (let i = 1; i < this.events.length; i++) {
                const start = this.events[i - 1][1], end = this.events[i][1];
                if (end - start >= minimumSeconds) found.push([start, end]);
            }
            return found;
        }

        /** Is anything still going to change (more events, or an active blink)? */
        animating() {
            return !this.done() || this.blink.some((process) => process && process[2] && process[3]) ||
                this.inks.some((ink) => ink[0] === 'k' && ink[5] && ink[6]);
        }

        colorOf(ink, time) {
            if (ink[0] === 'c') return ink[1];
            if (ink[0] === 'k') {
                const [, kind, value, toAddress, toColor, onTenths, offTenths, delayTenths, startTime] = ink;
                let color = kind === 'm' ? this.map[pythonMod(value, 16)] : value;
                if (onTenths && offTenths && time !== null && time !== undefined) {
                    const phase = time - startTime - 0.1 * delayTenths;
                    if (phase >= 0 && (phase % (0.1 * (onTenths + offTenths))) < 0.1 * onTenths) {
                        color = toAddress >= 0 ? this.map[pythonMod(toAddress, 16)] : toColor;
                    }
                }
                return color;
            }
            let address, color;
            if (ink[0] === 'm') { address = pythonMod(ink[1], 16); color = this.map[address]; }
            else { address = pythonMod(ink[2], 16); color = ink[1]; }
            const process = this.blink[address];
            if (process && time !== null && time !== undefined) {
                const [toAddress, toColor, onTenths, offTenths, delayTenths, startTime] = process;
                if (onTenths && offTenths) {
                    const phase = time - startTime - 0.1 * delayTenths;
                    if (phase >= 0 && (phase % (0.1 * (onTenths + offTenths))) < 0.1 * onTenths) {
                        color = toAddress >= 0 ? this.map[pythonMod(toAddress, 16)] : toColor;
                    }
                }
            }
            return color;
        }

        /** RGB for every ink at `time` (null = blinking colors in their "on" phase). */
        palette(time) { return this.inks.map((ink) => colorToRgb(this.colorOf(ink, time))); }

        /** Write the frame at `time` into an RGBA buffer (Uint8ClampedArray, w*h*4), top row first. */
        paintRGBA(rgba, time) {
            const palette = this.palette(time), { gw: width, gh: height } = this, sweep = this.sweep;
            // Rows a sweep has not reached yet still show what was there before it
            let swept = null;
            if (sweep) {
                const fraction = Math.min(1, Math.max(0, (this.sweepTime - sweep.start) / (sweep.end - sweep.start)));
                const reach = sweep.low + fraction * (sweep.high - sweep.low);
                swept = (row) => row < sweep.low || row >= sweep.high || (sweep.up ? row < reach : row >= sweep.high - (reach - sweep.low));
            }
            for (let row = 0; row < height; row++) {
                const cells = swept && !swept(row) ? sweep.before : this.surf.cells;
                const source = row * width, target = (height - 1 - row) * width * 4;   // raster row 0 is the bottom
                for (let column = 0; column < width; column++) {
                    const inkId = cells[source + column], [red, green, blue] = palette[inkId < 0 ? 0 : inkId];
                    const offset = target + column * 4;
                    rgba[offset] = red; rgba[offset + 1] = green; rgba[offset + 2] = blue; rgba[offset + 3] = 255;
                }
            }
            return rgba;
        }
    }

    // * * * SVG export (after decode-orc PR #328's catalogue_svg_document) * * *
    /*
    * A page as an SVG document drawn from the receiver's cells: each run of cells one ink covers is a rectangle, so
    * the document is the screen the Player paints, as vectors. Animated, it plays the presentation with SMIL (SVG 1.1
    * §19), which a web browser runs with no script:
    *   - what each moment of the page's drawing adds (the cells it changed) is a group kept hidden until then;
    *   - a fill or clear a receiver swept onto the screen is revealed through a clip that grows over the sweep;
    *   - an ink whose color changes (a color-map change, a blink process) paints from a one-stop gradient whose stop
    *     color follows the ink's track, and the blinking repeats forever once the page is drawn.
    * Still, it is the finished page with blinking colors in their "on" phase, as the PNGs show it.
    */
    const SVG_WIDTH = 1536, SVG_HEIGHT = 1152, MAX_TRACK_STEPS = 4000;
    const hexColor = (color) => `#${colorToRgb(color).map((level) => level.toString(16).padStart(2, '0')).join('')}`;
    const svgTime = (seconds) => `${Math.max(0, Math.round(seconds * 1000)) / 1000}s`;

    /** The rectangles (x, y, width, height, ink id) covering the cells `wanted` picks out, y counted down from the top. */
    const cellRectangles = (cells, width, height, wanted) => {
        const rectangles = [], open = new Map();          // run key "x,w,ink" → rectangle still growing downward
        for (let y = 0; y < height; y++) {
            const row = height - 1 - y, runs = new Map();
            for (let x = 0; x < width;) {
                const at = row * width + x;
                if (!wanted(at)) { x++; continue; }
                const ink = Math.max(0, cells[at]);
                let end = x + 1;
                while (end < width && wanted(row * width + end) && Math.max(0, cells[row * width + end]) === ink) end++;
                const key = `${x},${end - x},${ink}`, growing = open.get(key);
                if (growing && growing[1] + growing[3] === y) { growing[3]++; runs.set(key, growing); }
                else { const rectangle = [x, y, end - x, 1, ink]; rectangles.push(rectangle); runs.set(key, rectangle); }
                x = end;
            }
            open.clear();
            for (const [key, rectangle] of runs) open.set(key, rectangle);
        }
        return rectangles;
    };

    /**
     * An ink's color over time: [[time, color], …] up to `loopStart`, then (if it blinks for good) one period of
     * `loop` repeated forever from `loopStart`.
     */
    const inkTrack = (player, ink, states) => {
        const steps = [];
        const add = (time, color) => { if (!steps.length || steps[steps.length - 1][1] !== color) steps.push([time, color]); };
        const processOf = () => {
            if (ink[0] === 'k') return ink[5] && ink[6] ? [ink[5], ink[6], ink[7], ink[8]] : null;
            const address = pythonMod(ink[0] === 'm' ? ink[1] : ink[2], 16), process = player.blink[address];
            return process && process[2] && process[3] ? [process[2], process[3], process[4], process[5]] : null;
        };
        const colorAt = (time) => player.colorOf(ink, time);
        let loop = null;
        states.forEach(([from, map, blink], index) => {
            const to = index + 1 < states.length ? states[index + 1][0] : Infinity;
            player.map = map; player.blink = blink;
            add(from, colorAt(from));
            const process = processOf();
            if (!process) return;
            const [on, off, delay, start] = process, period = 0.1 * (on + off), first = start + 0.1 * delay;
            // The toggles inside this stretch: on at first + k·period, off a tenth·on later
            let k = Math.max(0, Math.floor((from - first) / period));
            for (; steps.length < MAX_TRACK_STEPS; k++) {
                const onAt = first + k * period, offAt = onAt + 0.1 * on;
                if (to === Infinity && onAt >= from) {
                    loop = { start: onAt, period, on: colorAt(onAt + 1e-6), off: colorAt(offAt + 1e-6), onShare: on / (on + off) };
                    return;
                }
                if (onAt >= to) return;
                if (onAt >= from) add(onAt, colorAt(onAt + 1e-6));
                if (offAt >= from && offAt < to) add(offAt, colorAt(offAt + 1e-6));
            }
        });
        if (loop && loop.on === loop.off) loop = null;
        return { steps, loop };
    };

    const pageSVG = (page, [gridWidth, gridHeight] = [256, 200], { font = null, animated = true, title = '' } = {}) => {
        const player = new Player(page, [gridWidth, gridHeight], { font });
        const escapeText = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const head = `<svg xmlns="http://www.w3.org/2000/svg" width="${SVG_WIDTH}" height="${SVG_HEIGHT}" ` +
            `viewBox="0 0 ${gridWidth} ${gridHeight}" preserveAspectRatio="none" shape-rendering="crispEdges">` +
            (title ? `<title>${escapeText(title)}</title>` : '');
        const drawRectangles = (rectangles, fillOf) => rectangles.map(([x, y, width, height, ink]) =>
            `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${fillOf(ink)}"/>`).join('');
        if (!animated) {
            player.advance(null);
            const palette = player.inks.map((ink) => hexColor(player.colorOf(ink, null)));
            const cells = player.surf.cells;
            return `${head}${drawRectangles(cellRectangles(cells, gridWidth, gridHeight, () => true), (ink) => palette[ink])}</svg>`;
        }

        // Play the page event by event, the way Player.advance does, noting what each moment changed
        const layers = [], states = [[0, [...player.map], [...player.blink]]];
        const options = { pen: (ink) => player.pen(ink) };
        const events = player.events;
        let previous = new Int32Array(player.surf.cells), current = null;
        const scale = gridHeight / DISPLAY_HEIGHT;
        const flush = () => {
            if (!current) return;
            const cells = player.surf.cells, changed = (at) => cells[at] !== previous[at];
            const rectangles = cellRectangles(cells, gridWidth, gridHeight, changed);
            if (rectangles.length) layers.push({ ...current, rectangles });
            previous = new Int32Array(cells);
            current = null;
        };
        for (const [type, at, payload] of events) {
            if (type === 'map' || type === 'blink') {
                if (type === 'map') player.map = payload; else player.blink = payload;
                const state = [at, [...player.map], [...player.blink]];
                if (states[states.length - 1][0] === at) states[states.length - 1] = state; else states.push(state);
                continue;
            }
            const duration = type === 'clear' ? payload || 0 : type === 'p' ? payload.draw || 0 : 0;
            const rows = type === 'clear' ? [0, DISPLAY_HEIGHT] : type === 'p' && duration > 0 ? paceFillRows(payload) : null;
            const swept = page.sweep && rows && duration > 0;
            const begin = swept ? at - duration : at;
            if (swept || !current || current.sweep || current.begin !== begin) flush();
            if (type === 'p') drawPrimitive(player.rasteriser, payload, page, options);
            else if (type === 'clear') player._newSurface();
            if (!current) current = { begin };
            if (swept) {
                current.sweep = {
                    end: at, up: page.sweep === 'up',
                    low: Math.max(0, Math.floor(rows[0] * scale)), high: Math.min(gridHeight, Math.ceil(rows[1] * scale))
                };
                flush();
            }
        }
        flush();
        // A sweep is cut short by whatever is drawn next, as the Player cuts it
        layers.forEach((layer, index) => {
            if (layer.sweep && index + 1 < layers.length) layer.sweep.cut = layers[index + 1].begin;
        });

        // Inks: a fixed color, or a gradient whose stop follows the ink's track
        const definitions = [], fills = player.inks.map((ink, id) => {
            const { steps, loop } = inkTrack(player, ink, states);
            if (steps.length === 1 && !loop) return hexColor(steps[0][1]);
            const name = `ink${id}`;
            let animations = '';
            const introEnd = loop ? loop.start : steps[steps.length - 1][0];
            if (steps.length > 1 && introEnd > 0) {
                const keyTimes = steps.map(([time]) => Math.min(1, time / introEnd).toFixed(5)).join(';');
                animations += `<animate attributeName="stop-color" calcMode="discrete" dur="${svgTime(introEnd)}" fill="freeze" ` +
                    `values="${steps.map(([, color]) => hexColor(color)).join(';')}" keyTimes="${keyTimes}"/>`;
            }
            if (loop) {
                animations += `<animate attributeName="stop-color" calcMode="discrete" begin="${svgTime(loop.start)}" ` +
                    `dur="${svgTime(loop.period)}" repeatCount="indefinite" values="${hexColor(loop.on)};${hexColor(loop.off)}" ` +
                    `keyTimes="0;${loop.onShare.toFixed(5)}"/>`;
            }
            definitions.push(`<linearGradient id="${name}"><stop offset="0" stop-color="${hexColor(steps[0][1])}">${animations}</stop></linearGradient>`);
            return `url(#${name})`;
        });

        const body = layers.map((layer, index) => {
            let opening = '<g', inner = '', clip = '';
            if (layer.begin > 0) {
                opening += ' visibility="hidden"';
                inner += `<set attributeName="visibility" to="visible" begin="${svgTime(layer.begin)}" fill="freeze"/>`;
            }
            if (layer.sweep) {
                // The band the sweep crosses grows from its starting edge; the rows outside it show at once
                const { low, high, up, end, cut } = layer.sweep, top = gridHeight - high, bottom = gridHeight - low;
                const stop = cut !== undefined && cut < end ? cut : end, span = high - low, length = end - layer.begin;
                // Row by row as the Player shows it: sweeping up, k rows are in once the sweep is past (k − 1) / span of
                // its time; sweeping down, once it is past k / span
                const fraction = Math.min(1, (stop - layer.begin) / Math.max(1e-6, length)), lag = up ? 1 : 0;
                const heights = [], keyTimes = [];
                for (let k = up ? 1 : 0; k <= span && (k - lag) / span <= fraction; k++) {
                    heights.push(k);
                    keyTimes.push(Math.min(1, ((k - lag) / span) / Math.max(1e-6, fraction)).toFixed(5));
                }
                if (!heights.length) { heights.push(0); keyTimes.push('0'); }
                const step = (attribute, values) => `<animate attributeName="${attribute}" calcMode="discrete" ` +
                    `values="${values.join(';')}" keyTimes="${keyTimes.join(';')}" begin="${svgTime(layer.begin)}" ` +
                    `dur="${svgTime(Math.max(0.001, stop - layer.begin))}" fill="freeze"/>`;
                const finish = (attribute, to) => (stop < end ? `<set attributeName="${attribute}" to="${to}" begin="${svgTime(stop)}" fill="freeze"/>` : '');
                const band = up
                    ? `<rect x="0" y="${bottom}" width="${gridWidth}" height="0">${step('y', heights.map((k) => bottom - k))}` +
                    `${step('height', heights)}${finish('y', top)}${finish('height', span)}</rect>`
                    : `<rect x="0" y="${top}" width="${gridWidth}" height="0">${step('height', heights)}${finish('height', span)}</rect>`;
                clip = `<clipPath id="sweep${index}"><rect x="0" y="0" width="${gridWidth}" height="${top}"/>` +
                    `<rect x="0" y="${bottom}" width="${gridWidth}" height="${gridHeight - bottom}"/>${band}</clipPath>`;
                opening += ` clip-path="url(#sweep${index})"`;
            }
            return `${clip}${opening}>${inner}${drawRectangles(layer.rectangles, (ink) => fills[ink])}</g>`;
        }).join('');
        // The screen starts black
        return `${head}<defs>${definitions.join('')}</defs><rect width="${gridWidth}" height="${gridHeight}" fill="#000000"/>${body}</svg>`;
    };

    // * * * Page text, as it remains on screen (for search and screen readers) * * *
    // * A later character replaces an earlier one in the same place, a filled rectangle wipes text under it, and drop shadows (the same text a pixel away) are not repeated.
    const pageText = (page) => {
        const placed = new Map();          // position key → [y, x, height, width, text, order]
        let order = 0, pendingAccents = '';
        for (const prim of page.prims) {
            // A scroll moves what is already on the screen: lines scrolled off stay in the text, in their order
            if (prim.kind === 'scroll') {
                const [dx, dy] = prim.points[0] || [0, 0];
                const moved = [...placed.values()].map(([y, x, ...rest]) => [y + dy, x + dx, ...rest]);
                placed.clear();
                for (const entry of moved) placed.set(`${roundHalfEven(entry[1] * 1024)},${roundHalfEven(entry[0] * 1024)}`, entry);
                continue;
            }
            if (prim.kind === 'rect' && prim.filled) {
                const [x0, y0] = prim.origin, x1 = x0 + prim.size[0], y1 = y0 + prim.size[1];
                const minX = Math.min(x0, x1), maxX = Math.max(x0, x1), minY = Math.min(y0, y1), maxY = Math.max(y0, y1);
                for (const [key, [y, x, height, width]] of [...placed]) {
                    const centreX = x + width / 2, centreY = y + height / 2;
                    if (minX <= centreX && centreX <= maxX && minY <= centreY && centreY <= maxY) placed.delete(key);
                }
                continue;
            }
            if (prim.kind !== 'char' || prim.rep === 'M' || prim.rep === 'D') continue;
            if (prim.rep === 'S' && isNonSpacingAccent(prim.char)) {
                pendingAccents += FONT.SUPPLEMENTARY[prim.char - 0x20];
                continue;
            }
            const character = (prim.rep === 'P' && prim.char >= 0x20 && prim.char < 0x7F) ? String.fromCharCode(prim.char)
                : (prim.rep === 'S' ? FONT.SUPPLEMENTARY[prim.char - 0x20] : ' ');
            const [x, y] = prim.origin, width = Math.abs(prim.size[0]), height = Math.abs(prim.size[1]);
            const text = character + pendingAccents;
            pendingAccents = '';
            if (text.trim()) {
                const isShadow = [...placed.values()].slice(-120).some(([placedY, placedX, , , placedText]) =>
                    placedText === text && Math.abs(placedX - x) < width * 0.34 && Math.abs(placedY - y) < height * 0.34);
                if (isShadow) continue;
            }
            const key = `${roundHalfEven(x * 1024)},${roundHalfEven(y * 1024)}`;   // same position, to sub-pixel accuracy
            placed.delete(key);
            order++;
            placed.set(key, [y, x, height, width, text, order]);
        }
        const roundTo6 = (value) => Math.round(value * 1e6) / 1e6;
        const inReadingOrder = [...placed.values()].sort((a, b) => (roundTo6(b[0]) - roundTo6(a[0])) || (a[1] - b[1]));
        if (!inReadingOrder.length) return '';
        const output = [];
        let [lineY, , lineHeight] = inReadingOrder[0];
        inReadingOrder.forEach(([y, , height, , text], i) => {
            if (i && Math.abs(y - lineY) > Math.max(Math.max(lineHeight, height) / 2.0, 1e-6)) {
                output.push('\n');
                lineY = y;
                lineHeight = height;
            }
            output.push(text);
        });
        return output.join('').split('\n').map((line) => line.replace(/\s+$/, '')).join('\n');
    };

    // * * * Captions (CEA-516 §7.3.10, decode-orc's nabts_caption_stream) * * *
    /**
     * Every caption a recording carried, in the order sent. Captions go out as records at one address whose version steps
     * on with each new caption, and there are sixteen versions: over a recording each is used again and again for captions
     * that share nothing but the number (CBS 1985-12-09 sent 1,750 under sixteen), so the catalog, which keys a record by
     * its version, holds only the last sixteen or a blend of them. Here a caption is a run of arrivals at one channel and
     * address under one version; only the copies of a run are voted together, and it is dated by the run's first packet.
     */
    const MAX_CAPTIONS = 16384, MAX_CAPTION_COPIES = 16, MAX_OPEN_CAPTIONS = 16;
    class CaptionStream {
        constructor() { this.closed = []; this.open = new Map(); this.addresses = new Set(); this.sequence = 0; this.dropped = 0; }

        /** A flag byte is Hamming 8/4 and a burst can set a bit silently, so a corrected header is believed only where the rest of it agrees. */
        accepts(message) {
            if (!isPresentation(message.type)) return false;
            const noncyclic = message.type === 1, known = this.addresses.has(`${message.channel},${message.address}`);
            if (message.flags.caption) return message.attested || noncyclic || known;
            return noncyclic && !message.attested && known;      // a caption whose flag was misread as clear
        }

        add(message) {
            if (!this.accepts(message)) return;
            const key = `${message.channel},${message.address}`;
            this.addresses.add(key);
            let run = this.open.get(key);
            if (!run || run.version !== message.version) {
                if (run) this._close(key);
                else if (this.open.size >= MAX_OPEN_CAPTIONS) {
                    this._close([...this.open].reduce((a, b) => (b[1].sequence < a[1].sequence ? b : a))[0]);
                }
                run = {
                    version: message.version, sequence: this.sequence++, first: message.clock, last: message.clock,
                    best: message, bestIntact: message.complete && message.intact, copies: [], seen: 0, intact_n: 0, attested_n: 0, header_attested_n: 0
                };
                this.open.set(key, run);
            }
            const intact = message.complete && message.intact;
            if (run.best !== message && ((intact && !run.bestIntact) || (intact === run.bestIntact && message.data.length > run.best.data.length))) {
                run.best = message; run.bestIntact = intact;
            }
            if (message.aligned && run.copies.length < MAX_CAPTION_COPIES) run.copies.push([message.data, message.present]);
            run.last = message.clock;
            run.seen++;
            if (intact) run.intact_n++;
            if (message.attested) run.attested_n++;
            if (message.header_attested) run.header_attested_n++;
        }

        _close(key) {
            const run = this.open.get(key), { best } = run;
            this.open.delete(key);
            if (this.closed.length >= MAX_CAPTIONS) { this.dropped++; return; }
            const voted = !run.bestIntact && run.copies.length > 0, [data, present] = voted ? voteRecord(run.copies) : [best.data, best.present];
            this.closed.push({
                channel: best.channel, address: best.address, long_form: best.long_form,
                addr_text: best.long_form ? toHex(best.address, 9) : addressText(best.address),
                version: run.version, content: 0, edition: 1, editions: 1, type: best.type, records: best.records, complete: best.complete,
                more_address: null, flags: { ...Object.fromEntries(FLAGS_VOTED.map((name) => [name, !!best.flags[name]])), caption: true },
                data, present, first: run.first, last: run.last, seen: run.seen, intact_n: run.intact_n, attested_n: run.attested_n,
                header_attested_n: run.header_attested_n, copies_voted: voted ? run.copies.length : 0, unconfirmed: false, purpose: '',
                sequence: run.sequence
            });
        }

        /** The captions, oldest first, numbered from 1. */
        captions() {
            for (const key of [...this.open.keys()]) this._close(key);
            this.closed.sort((a, b) => a.sequence - b.sequence);
            return this.closed.map(({ sequence, ...caption }, index) => ({ ...caption, number: index + 1 }));
        }
    }

    /**
     * Draw captions, each by itself over transparent black as §5.2.7.3 presets the screen, giving every one a `page`
     * and its `text`. They are kept out of interpret(), whose page chains they are no part of.
     */
    const interpretCaptions = (captions, grid = [256, 200], { font = null, pace = 'off', support = null } = {}) => {
        const interpreter = new Interpreter(grid, { font, pace });
        for (const caption of captions) {
            interpreter.resetDecoder();
            if (support && caption.flags.support_needed) interpreter.run(support);
            interpreter.applyCaptionState();
            caption.page = interpreter.run(caption.data);
            caption.text = pageText(caption.page);
        }
        return captions;
    };

    // * * * Whole stream * * *
    const isPresentation = (recordType) => recordType === 0 || recordType === 1 || recordType === 3;

    /** A .t33 file → the record catalog and a summary. */
    const CONTINUITY_LOOKAHEAD = 128;
    /** The next data packet on `channel` among the packets after this one, or null. */
    const nextOnChannel = (queue, channel) => {
        for (const packet of queue) if (packet.valid && packet.channel === channel) return packet.sync ? null : packet;
        return null;
    };
    /**
     * How many packets were lost before this one, by the likeliest account of it and the channel's next few together:
     * each gap costs as many packets as it takes for lost, and each index byte the bits it is off from the index its
     * place asks for. A misread index alone reads as a jump, and the good index after it as another of nearly 16
     * packets (KWTV 1985-03-20: header 14, then 0 0 1 2, the first 0 a misread 15), which moved the rest of the page
     * 432 bytes down. Returns the packet's index, or -1 where no account is clearly the best.
     */
    const RUN_PACKETS = 7, GAP_COST = 2.0, LOST_COST = 0.5, BIT_COST = 1.0, MISREAD_MOST = 5.0, RUN_MARGIN = 0.5, RUN_GAIN = 5;
    const likeliestIndex = (packet, queue, group) => {
        const run = [packet];
        let toCome = 1;                                          // the group's packets that did arrive, from this one on
        for (const next of queue) {
            if (!next.valid || next.channel !== packet.channel) continue;
            if (next.sync) break;
            toCome++;
            if (run.length < RUN_PACKETS) run.push(next);
        }
        const room = group.header.further - group.packetsSeen;    // packets the group has yet to come, this one among them
        if (run.length < 3 || room < 1) return -1;
        const misread = (byte, index) => Math.min(MISREAD_MOST, BIT_COST * countSetBits(byte ^ HAMMING_CODEWORDS[index % 16]));
        const gapCost = (gap) => (gap ? GAP_COST + LOST_COST * gap : 0);
        const places = Math.min(room, 16 + run.length);
        // least[p]: the cheapest account of the packets from k on, the k-th being p places after the group's last
        let least = null;
        for (let k = run.length - 1; k >= 0; k--) {
            const now = new Array(places + 1).fill(Infinity);
            for (let place = k + 1; place <= places; place++) {
                let rest = 0;
                if (least) {
                    rest = place === places ? 0 : Infinity;    // (past the group's end the rest are another's)
                    if (place === places) rest = MISREAD_MOST * (run.length - 1 - k);
                    for (let next = place + 1; next <= places; next++) rest = Math.min(rest, least[next] + gapCost(next - place - 1));
                }
                now[place] = misread(run[k].ci_byte, group.lastIndex + place) + rest;
            }
            least = now;
        }
        let best = -1, bestCost = Infinity, secondCost = Infinity;
        for (let place = 1; place <= Math.min(places, 16); place++) {
            const cost = least[place] + gapCost(place - 1);
            if (cost < bestCost) { secondCost = bestCost; bestCost = cost; best = place; }
            else if (cost < secondCost) secondCost = cost;
        }
        // The indexes as read, taken at their word: believed where the group has room for all they say was lost, as a
        // recording that loses long stretches (KCTV 1985-08-25) does lose 16 packets on end
        let asRead = 0, lost = 0, last = group.lastIndex;
        for (const next of run) { const gap = pythonMod(next.ci - last - 1, 16); asRead += gapCost(gap); lost += gap; last = next.ci; }
        if (true && lost <= room - toCome) return -1;
        return asRead - bestCost >= RUN_GAIN && secondCost - bestCost >= RUN_MARGIN ? (group.lastIndex + best) % 16 : -1;
    };
    const correctContinuity = (packet, queue, assembler) => {
        if (!packet.valid || packet.sync) return;
        const open = assembler.openGroups.get(packet.channel);
        if (open) {
            const expected = (open.lastIndex + 1) % 16;
            const likeliest = packet.attested || packet.ci === expected ? likeliestIndex(packet, queue, open) : -1;
            if (likeliest >= 0 && likeliest !== packet.ci) {
                packet.ci = likeliest;
                packet.ci_byte = HAMMING_CODEWORDS[likeliest];
                assembler.stats.ci_misreads = (assembler.stats.ci_misreads || 0) + 1;
                return;
            }
            if (packet.ci === expected) return;
            const next = nextOnChannel(queue, packet.channel), after = next && nextOnChannel(queue.slice(queue.indexOf(next) + 1), packet.channel);
            // ... when its channel number was read cleanly (a packet out of step with a damaged channel number is as
            // likely another channel's, misaddressed here), its index byte is at most three bits from the expected
            // one's (a two-bit misread; further off, it's another group's packet) and the two packets after it follow on
            if (packet.attested && next && next.ci === (expected + 1) % 16 && after && after.ci === (expected + 2) % 16 &&
                countSetBits(packet.ci_byte ^ HAMMING_CODEWORDS[expected]) <= 3) {
                packet.ci = expected;
                packet.ci_byte = HAMMING_CODEWORDS[expected];
                assembler.stats.ci_misreads = (assembler.stats.ci_misreads || 0) + 1;
            }
            return;
        }
        // A packet on a channel with no group open, its channel number not read cleanly, that takes up exactly where
        // a group open on another channel left off (and that channel's next packet follows it) is that group's
        if (packet.attested) return;
        for (const [channel, group] of assembler.openGroups) {
            // Its channel number read two bits or less from that channel's
            const distance = [0, 1, 2].reduce((sum, k) => sum + countSetBits(packet.prefix[k] ^ HAMMING_CODEWORDS[(channel >> (8 - 4 * k)) & 0xF]), 0);
            if (distance > 2) continue;
            const expected = (group.lastIndex + 1) % 16;
            if (packet.ci !== expected) continue;
            const next = nextOnChannel(queue, channel);
            if (!next || next.ci !== (expected + 1) % 16) continue;
            packet.channel = channel;
            assembler.stats.channel_misreads = (assembler.stats.channel_misreads || 0) + 1;
            return;
        }
    };

    const catalogStream = (bytes, packetCount, lowNibbleFirst, catalog, onProgress, salvage = null, captionStream = null) => {
        const messages = [];
        const recordAssembler = new RecordAssembler((message) => messages.push(message));
        const groupAssembler = new GroupAssembler((group) => recordAssembler.add(group), false, lowNibbleFirst);
        if (salvage) groupAssembler.onLoose = (run) => salvage.add(run);
        // JS-only: a .t33 is read whole, so each packet is judged with the next few in view. A continuity index or
        // channel number misread past what its Hamming code corrects (WSBT 1984: a quarter of a group's packets) made
        // the group take the packet for a jump of many lost packets, close early, and leave the rest of its packets
        // with no group (seven in ten of that recording's packets). Where the packet's channel's next packet carries
        // the index after the one expected, the packet is the one expected
        const queue = [];
        const decodeAt = (index) => decodePacket(bytes.subarray(index * PACKET_SIZE, (index + 1) * PACKET_SIZE));
        for (let i = 0; i < Math.min(packetCount, CONTINUITY_LOOKAHEAD); i++) queue.push(decodeAt(i));
        for (let i = 0; i < packetCount; i++) {
            const packet = queue.shift();
            if (i + CONTINUITY_LOOKAHEAD < packetCount) queue.push(decodeAt(i + CONTINUITY_LOOKAHEAD));
            correctContinuity(packet, queue, groupAssembler);
            groupAssembler.add(packet);
            if (messages.length) {
                for (const message of messages) { catalog.merge(message); if (captionStream) captionStream.add(message); }
                messages.length = 0;
            }
            if (onProgress && i % 20000 === 0) onProgress(i, packetCount);
        }
        groupAssembler.flush();
        recordAssembler.flush();
        for (const message of messages) { catalog.merge(message); if (captionStream) captionStream.add(message); }
        return { groupAssembler, recordAssembler };
    };

    /**
     * JS-only: text messages a network sent its affiliates as another data service in the same lines (CBS 1992's
     * story advisories to WCAU, on channel CFD as group type 15). Each group opens with a header of its own, Hamming
     * coded; after it the groups of a channel, in turn, carry a wire-service stream: SOH, a header line ("v0474",
     * the source, the story's slug and time), STX, the text with "<" ending each line, ETX. Each message found becomes
     * a record of plain text (MSG0474), shown as a terminal shows it. Groups carrying other data (CBS's encoded files
     * between the messages) are passed over.
     */
    const FOREIGN_MAX_BYTES = 16 << 20, MESSAGE_ADDRESS_BASE = 2 ** 41, MESSAGE_MIN_TEXT = 40, MESSAGE_EDITION_STRIDE = 10000;
    const HAMMING_BYTES = new Set([0x15, 0x02, 0x49, 0x5E, 0x64, 0x73, 0x38, 0x2F, 0xD0, 0xC7, 0x8C, 0x9B, 0xA1, 0xB6, 0xFD, 0xEA]);
    const findWireMessages = (groups) => {
        const streams = new Map();
        for (const group of groups) {
            const key = `${group.channel},${group.type}`;
            if (!streams.has(key)) streams.set(key, []);
            streams.get(key).push(group);
        }
        const found = new Map();
        for (const list of streams.values()) {
            // The service's own header: the run of Hamming-coded bytes most of its groups open with
            const counts = new Map();
            for (const { data } of list) {
                let n = 0;
                while (n < data.length && n < 32 && HAMMING_BYTES.has(data[n])) n++;
                counts.set(n, (counts.get(n) || 0) + 1);
            }
            let header = 0, most = 0;
            for (const [n, count] of counts) if (count > most) { header = n; most = count; }
            // A header nibble that counts the groups (CBS: the fifth): where it skips, groups were lost there
            const nibble = (byte) => [...HAMMING_BYTES].indexOf(byte);
            let counter = -1;
            for (let at = 0; at < header && counter < 0; at++) {
                let steps = 0;
                for (let g = 1; g < list.length; g++) {
                    const a = nibble(list[g - 1].data[at]), b = nibble(list[g].data[at]);
                    if (a >= 0 && b >= 0 && (b - a + 16) % 16 === 1) steps++;
                }
                if (list.length > 4 && steps >= (list.length - 1) * 0.6) counter = at;
            }
            // The stream: each group's bytes after its header; a byte lost or failing parity read as DEL, and groups
            // lost marked with a NUL
            const bytes = [];
            let last = -1;
            for (const { data, present } of list) {
                if (counter >= 0) {
                    const value = nibble(data[counter]);
                    if (last >= 0 && value >= 0 && value !== (last + 1) % 16) bytes.push(0x00);
                    if (value >= 0) last = value;
                }
                for (let i = Math.min(header, data.length); i < data.length; i++) {
                    bytes.push((present && present.length && !present[i]) || !ODD_PARITY[data[i] & 0xFF] ? 0x7F : data[i] & 0x7F);
                }
            }
            const text = bytes.map((byte) => String.fromCharCode(byte)).join('');
            const pattern = /\x01(v(\d{4})\x1F([^\x02\x01]{0,240}))\x02([^\x01\x02\x03]*)(\x03)?/g;
            // (a NUL inside a message is a lost group: shown as "[...]")
            let match;
            while ((match = pattern.exec(text))) {
                const [, , number, heading, whole, ended] = match;
                // A message whose end never arrived stops at the first group lost: what follows the gap is the
                // service's next data, not the rest of the message
                const body = ended || !whole.includes('\x00') ? whole : whole.slice(0, whole.indexOf('\x00') + 1);
                const cleaned = body.replace(/\x7F/g, '?').replace(/\x00+/g, ' [...] ').replace(/<+\r\n/g, '\r\n').replace(/<+\s*$/g, '')
                    .replace(/[^\r\n\x20-\x7E]/g, '').replace(/^[\^]/, '');
                if (cleaned.replace(/\s/g, '').length < MESSAGE_MIN_TEXT) continue;
                const slug = (heading.match(/\b(BC-[^\s,]+)/) || [])[1] || '';
                // (CBS Newsnet 1989 leaves the heading's time at "00-00 0000": its own line under the heading has it)
                const when = (heading.match(/(\d\d-\d\d \d{4})\s*$/m) || []).filter((text) => !/^00-00/.test(text))[1] ||
                    (cleaned.match(/\b(\d\d?\/\d\d?\/\d\d \d\d?:\d\d)\b/) || [])[1] || '';
                const complete = !!ended && !body.includes('\x7F') && !body.includes('\x00');
                // CBS Newsnet 1989 numbers every message v0001: a message is its number and its slug (BC-KDW31TXT), a
                // copy sent again the same message
                const key = `${list[0].channel},${number},${slug}`;
                const previous = found.get(key);
                if (previous && (previous.message.complete || !complete)) continue;
                const data = [...cleaned].map((character) => character.charCodeAt(0));
                found.set(key, {
                    channel: list[0].channel, address: MESSAGE_ADDRESS_BASE + Number(number), addr_text: `MSG${number}`,
                    long_form: true, version: 0, content: 0, edition: 1, editions: 1, type: 0, records: 1, complete,
                    more_address: null, flags: Object.fromEntries(FLAGS_VOTED.map((name) => [name, false])),
                    data, present: new Array(data.length).fill(1), first: list[0].clock, last: list[list.length - 1].clock,
                    seen: 1, intact_n: 0, attested_n: 0, header_attested_n: 0, copies_voted: 0, unconfirmed: false,
                    identity_lost: true, purpose: '', message: { number, slug, when, group_type: list[0].type, complete }
                });
            }
        }
        // Messages sent a group at a time (CBS 1992 on channel CD0: "CALL", "FM LANE 29", "RE: CBS THIS MORNING
        // LISTINGS…"): each group, after its header, holds SOH and one part of the text, its header counting the
        // parts; the last part ends with ETX, a routing line and EOT. A group is sent twice over and the whole message
        // again, so each part is voted from every copy of it
        const partedOf = (list) => {
            const nibble = (byte) => [...HAMMING_BYTES].indexOf(byte);
            const parts = [];
            for (const { data, present, clock } of list) {
                let at = 0;
                while (at < data.length && HAMMING_BYTES.has(data[at])) at++;
                const counter = at > 4 ? nibble(data[4]) : -1;
                while (at < data.length && ((data[at] & 0x7F) === 0x00 || data[at] === 0x15)) at++;
                if (at >= data.length || (data[at] & 0x7F) !== 0x01 || (present && present.length && !present[at])) continue;
                const bytes = [];
                for (let i = at + 1; i < data.length; i++) {
                    bytes.push((present && present.length && !present[i]) || !ODD_PARITY[data[i] & 0xFF] ? -1 : data[i] & 0x7F);
                }
                parts.push({ counter, bytes, clock, ends: bytes.includes(0x03) });
            }
            // Runs of parts in turn, each to a part with ETX: one transmission of a message
            const messages = [];
            let run = [], last = null;
            for (const part of parts) {
                // A part sent twice running is another copy of it, even after the message it ends was closed
                if (last && part.counter === last.counter) { last.copies.push(part.bytes); last.ends ||= part.ends; continue; }
                const previous = run[run.length - 1];
                if (previous && part.counter !== (previous.counter + 1) % 16) { if (run.length) messages.push(run); run = []; }
                last = { counter: part.counter, copies: [part.bytes], ends: part.ends, clock: part.clock };
                run.push(last);
                if (part.ends) { messages.push(run); run = []; }
            }
            if (run.length) messages.push(run);
            // A message sent again is the same text: its parts' copies are voted together
            const voteBytes = (copies) => {
                const length = Math.max(...copies.map((copy) => copy.length)), out = [];
                for (let i = 0; i < length; i++) {
                    const counts = new Map();
                    for (const copy of copies) if (i < copy.length && copy[i] >= 0) counts.set(copy[i], (counts.get(copy[i]) || 0) + 1);
                    let best = -1, most = 0;
                    for (const [value, count] of counts) if (count > most) { best = value; most = count; }
                    out.push(best);
                }
                return out;
            };
            const merged = new Map();
            for (const message of messages) {
                if (!message[message.length - 1].ends && message.length < 2) continue;
                // The same message, sent again, has a first part of the same length that agrees nine bytes in ten
                // (copies damaged differently, so their texts are not equal)
                const first = voteBytes(message[0].copies);
                const same = (other) => {
                    if (Math.abs(other.length - first.length) > first.length / 20) return false;
                    let judged = 0, agreed = 0;
                    for (let i = 0; i < Math.min(first.length, other.length); i++) {
                        if (first[i] < 0 || other[i] < 0) continue;
                        judged++;
                        if (first[i] === other[i]) agreed++;
                    }
                    return judged >= 16 && agreed * 10 >= judged * 9;
                };
                let entry = [...merged.values()].find((candidate) => same(candidate.first) &&
                    candidate.parts.length === message.length);
                if (!entry) {
                    entry = { parts: [], clock: message[0].clock, whole: false, first };
                    merged.set(merged.size, entry);
                }
                message.forEach((part, k) => {
                    if (!entry.parts[k]) entry.parts[k] = [];
                    // The routing line after ETX differs from one sending to the next: the copies end at ETX
                    entry.parts[k].push(...part.copies.map((copy) => (copy.includes(0x03) ? copy.slice(0, copy.indexOf(0x03) + 1) : copy)));
                });
                if (message[0].counter >= 0 && message[message.length - 1].ends) entry.whole = true;
            }
            return [...merged.values()].map((entry) => {
                let text = '', lost = false;
                for (const copies of entry.parts) {
                    if (!copies || !copies.length) { text += ' [...] '; lost = true; continue; }
                    const voted = voteBytes(copies);
                    const end = voted.indexOf(0x03);
                    for (const byte of end >= 0 ? voted.slice(0, end) : voted) {
                        if (byte < 0) { text += '?'; lost = true; } else text += String.fromCharCode(byte);
                    }
                    if (end >= 0) break;
                }
                return { text, complete: entry.whole && !lost, clock: entry.clock };
            });
        };
        let partedNumber = 0;
        for (const list of streams.values()) {
            if ([...found.values()].some((record) => record.channel === list[0].channel)) continue;
            for (const { text, complete, clock } of partedOf(list)) {
                const cleaned = text.replace(/[^\r\n\x20-\x7E]/g, '').replace(/\n{4,}/g, '\n\n\n');
                if (cleaned.replace(/\s/g, '').length < MESSAGE_MIN_TEXT) continue;
                const number = String(++partedNumber).padStart(4, '0');
                const subject = (cleaned.match(/^RE:\s*(.+)$/m) || [])[1]?.trim() || cleaned.trim().split(/\r?\n/)[0].trim();
                const data = [...cleaned].map((character) => character.charCodeAt(0));
                found.set(`${list[0].channel},${number}`, {
                    channel: list[0].channel, address: MESSAGE_ADDRESS_BASE + Number(number), addr_text: `MSG${number}`,
                    long_form: true, version: 0, content: 0, edition: 1, editions: 1, type: 0, records: 1, complete,
                    more_address: null, flags: Object.fromEntries(FLAGS_VOTED.map((name) => [name, false])),
                    data, present: new Array(data.length).fill(1), first: clock, last: clock,
                    seen: 1, intact_n: 0, attested_n: 0, header_attested_n: 0, copies_voted: 0, unconfirmed: false,
                    identity_lost: true, purpose: '', message: { number, slug: subject.slice(0, 60), when: '', group_type: list[0].type, complete }
                });
            }
        }
        // Messages that share a number are told apart as editions, in the order they were sent
        const records = [...found.values()].sort((a, b) => a.channel - b.channel || a.address - b.address || a.first - b.first);
        const sharing = new Map();
        for (const record of records) {
            const key = `${record.channel},${record.address}`;
            if (!sharing.has(key)) sharing.set(key, []);
            sharing.get(key).push(record);
        }
        for (const list of sharing.values()) {
            if (list.length < 2) continue;
            list.forEach((record, k) => {
                record.edition = k + 1; record.editions = list.length;
                record.address += k * MESSAGE_EDITION_STRIDE;
            });
        }
        return records;
    };

    const readT33 = (input, onProgress, { references = [] } = {}) => {
        if (typeof onProgress === 'object' && onProgress !== null) return readT33(input, null, onProgress);
        const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
        const packetCount = Math.floor(bytes.length / PACKET_SIZE);
        const lowNibbleFirst = detectHeaderNibbleOrder(bytes, packetCount);
        const catalog = new Catalog();
        const salvage = new Salvage(), captionStream = new CaptionStream();
        const { groupAssembler, recordAssembler } = catalogStream(bytes, packetCount, lowNibbleFirst, catalog, onProgress, salvage, captionStream);
        const reconciled = catalog.reconcile();
        // decode-orc PR #328: a stream where under a tenth of the packets arrived with a whole prefix is another
        // signal read as NABTS (every NABTS recording measured has at least 72 %), and nothing is listed
        const stats = groupAssembler.stats, notNabts = stats.packets >= 200 && stats.prefix_whole * 10 < stats.packets;
        const records = notNabts ? [] : catalog.records();
        const salvaged = notNabts ? null : salvage.apply(records);
        const messages = notNabts ? [] : findWireMessages(recordAssembler.foreignGroups);
        for (const message of messages) records.push(message);
        for (const record of records) delete record.thin_copies;
        // Other recordings of the same service, given as { label, bytes } (or bytes), fill the pages this one caught badly
        const filled = references.length ? fillFromReferences(records, references.map((reference, index) => {
            const { label = `reference ${index + 1}`, bytes: referenceBytes = reference } = reference instanceof Uint8Array || reference instanceof ArrayBuffer ? {} : reference;
            return { label, records: readT33(referenceBytes).records };
        })) : 0;
        const captions = notNabts ? [] : captionStream.captions();
        return {
            records,
            captions,                                  // every caption sent, in order (records keeps one a version)
            summary: {
                captions: captions.length,
                packets: packetCount, header_nibble_order: lowNibbleFirst ? 'low first' : 'high first',
                groups: groupAssembler.stats, records: recordAssembler.stats,
                foreign: recordAssembler.foreign, identities_folded: reconciled.folded, identities_dropped: reconciled.dropped,
                identities_kept: reconciled.kept, identities_misaddressed: reconciled.misaddressed,
                pages_with_contents: [...catalog.identities.values()].filter((contents) => contents.length > 1).length, cataloged: records.length, not_nabts: notNabts, salvage: salvaged, messages: messages.length, filled_from_references: filled
            }
        };
    };

    // ---------------------------------------------------------------------------
    // Pages filled from other recordings of the same service
    // ---------------------------------------------------------------------------
    /**
     * A page a recording caught once or twice, or with packets lost, takes the bytes of the same page as another
     * recording received it better. CBS sent its 1985 ad and feature series (000500000, 000500100) as one carousel to
     * every station, about sixty pages on one page number with the version counting round, so a recording catches each
     * page once or twice; KWTV 1985-03-20 caught none of them whole, while WCBS 1985-03-23 and KLFY 1985-03-24 have
     * most of them whole, under other version numbers. The other page must be the same page: same channel, address
     * and length, nine in ten of its bytes the same, in place or moved by whole packets.
     */
    const REFERENCE_MAX_SEEN = 2, REFERENCE_AGREEMENT = 0.9, REFERENCE_SINGLE_AGREEMENT = 0.85, REFERENCE_MOVED_PACKETS = 16;
    const lostCount = (record) => (record.present && record.present.length ? record.present.filter((value) => !value).length : 0);
    const referenceAgreement = (target, other) => {
        const usable = (record, i) => !(record.present && record.present.length) || !!record.present[i];
        let judged = 0, agreed = 0;
        for (let i = 0; i < target.data.length; i++) {
            if (!usable(target, i) || !usable(other, i)) continue;
            judged++;
            if ((target.data[i] & 0x7F) === (other.data[i] & 0x7F)) agreed++;
        }
        const inPlace = judged >= IDENTITY_MIN_JUDGED ? agreed / judged : 0;
        if (inPlace >= REFERENCE_AGREEMENT) return inPlace;
        // Blocks a packet long, moved by whole packets (packets set in the wrong places)
        const slips = [0];
        for (let k = 1; k <= REFERENCE_MOVED_PACKETS; k++) slips.push(27 * k, -27 * k, 28 * k, -28 * k);
        let blocks = 0, found = 0;
        for (let b = 0; b < target.data.length; b += 27) {
            const end = Math.min(b + 27, target.data.length);
            let held = 0;
            for (let i = b; i < end; i++) if (usable(target, i)) held++;
            if (held < 20) continue;
            blocks++;
            for (const slip of slips) {
                let seen = 0, same = 0;
                for (let i = b; i < end; i++) {
                    const j = i + slip;
                    if (!usable(target, i) || j < 0 || j >= other.data.length || !usable(other, j)) continue;
                    seen++;
                    if ((target.data[i] & 0x7F) === (other.data[j] & 0x7F)) same++;
                }
                if (seen >= 20 && same >= seen * 0.9) { found++; break; }
            }
        }
        return blocks >= 4 ? Math.max(inPlace, found / blocks) : inPlace;
    };
    /**
     * Fill `records` from the records of other recordings ([{ label, records }]); returns how many were filled. A
     * filled record keeps its name and carries `filled_from` ({ label, name, agreement }).
     */
    const fillFromReferences = (records, references) => {
        const pool = new Map();
        for (const { label, records: list } of references) {
            for (const other of list || []) {
                if (!other.data || !other.data.length || other.message || other.identity_lost || !isPresentation(other.type)) continue;
                const key = `${other.channel},${other.address},${other.data.length}`;
                if (!pool.has(key)) pool.set(key, []);
                pool.get(key).push({ label, other });
            }
        }
        let filled = 0;
        for (const record of records) {
            if (!record.data || !record.data.length || record.message || record.identity_lost || !isPresentation(record.type)) continue;
            const lost = lostCount(record);
            if ((record.seen || 0) > REFERENCE_MAX_SEEN && !lost) continue;
            const better = (other) => (other.intact_n || 0) > (record.intact_n || 0) ||
                ((other.intact_n || 0) === (record.intact_n || 0) && lostCount(other) < lost && (other.seen || 0) >= (record.seen || 0));
            let best = null, bestShare = 0;
            for (const candidate of pool.get(`${record.channel},${record.address},${record.data.length}`) || []) {
                if (!better(candidate.other)) continue;
                const share = referenceAgreement(record, candidate.other);
                if (share > bestShare || (share === bestShare && best && (candidate.other.intact_n || 0) > (best.other.intact_n || 0))) {
                    best = candidate; bestShare = share;
                }
            }
            // A single copy, never whole, is judged on what little of it is right (two different Wherehouse sale pages
            // of one layout agree in two bytes of three)
            const bar = (record.seen || 0) <= 1 && !record.intact_n ? REFERENCE_SINGLE_AGREEMENT : REFERENCE_AGREEMENT;
            if (!best || bestShare < bar) continue;
            record.data = best.other.data.slice();
            record.present = best.other.present ? best.other.present.slice() : best.other.present;
            record.filled_from = { label: best.label, name: recordName(best.other), agreement: Number(bestShare.toFixed(3)) };
            filled++;
        }
        return filled;
    };

    /** Interpret every presentation record into a page (like nabts_interpret_records). */
    // ---------------------------------------------------------------------------
    // Reconstruction of lost bytes from a record library (decode-orc PR #328, nabts_record_library.cpp and
    // naplps_reconstruct.cpp). A service writes its pages from templates, so a stretch a recording lost very often
    // stands, complete, in another record: where the bytes either side of the hole occur in such a record exactly
    // the hole's length apart, what lies between them there is what the hole lost.
    // ---------------------------------------------------------------------------
    const LIBRARY_ANCHOR_BYTES = 12, LIBRARY_MAX_CONTEXT = 64, LIBRARY_TRUSTED_CONTEXT = 56, LIBRARY_MIN_DISTINCT = 4;
    const LIBRARY_PREFERENCE_MARGIN = 16, LIBRARY_DOMINANT_RATIO = 10, LIBRARY_DOMINANT_MIN_RECORDS = 2;
    const LIBRARY_DOMINANT_CONTEXT = 32, LIBRARY_SAMPLE_STRIDE = 4;
    const SHIFT_MARGIN = 1.1, SHIFT_EVIDENCE_BYTES = 6, DIALECT_WINDOW_BYTES = 32;

    const libraryPresent = (present, index) => !present || !present.length || (index < present.length && present[index] !== 0);
    /** A byte that can stand in a context or a fill: delivered, and not the 0x00 a lost packet's filler reads as. */
    const libraryUsable = (data, present, index) => index < data.length && data[index] !== 0 && libraryPresent(present, index);

    /** A 12-byte anchor's hash as one number (two 26-bit lanes); one in four is sampled, chosen by the hash itself. */
    const anchorHash = (data, at) => {
        let a = 0x811C9DC5, b = 0x01000193;
        for (let i = 0; i < LIBRARY_ANCHOR_BYTES; i++) {
            const byte = data[at + i] + 1;
            a = Math.imul(a ^ byte, 0x01000193);
            b = Math.imul(b + byte, 0x5BD1E995) ^ (b >>> 15);
        }
        a ^= a >>> 13; a = Math.imul(a, 0x85EBCA6B); a ^= a >>> 16;
        b ^= b >>> 13; b = Math.imul(b, 0xC2B2AE35); b ^= b >>> 16;
        return (a >>> 6) * 67108864 + (b >>> 6);
    };
    const anchorSampled = (hash) => hash % LIBRARY_SAMPLE_STRIDE === 0;

    class RecordLibrary {
        constructor() { this.records = []; this.anchors = new Map(); }

        add(record) { this.records.push(record); return this.records.length - 1; }

        build() {
            this.anchors.clear();
            this.records.forEach(({ data, present }, r) => {
                if (data.length < LIBRARY_ANCHOR_BYTES) return;
                let unusable = 0;
                for (let i = 0; i < data.length; i++) {
                    if (!libraryUsable(data, present, i)) unusable++;
                    if (i >= LIBRARY_ANCHOR_BYTES && !libraryUsable(data, present, i - LIBRARY_ANCHOR_BYTES)) unusable--;
                    if (i + 1 < LIBRARY_ANCHOR_BYTES || unusable !== 0) continue;
                    const start = i + 1 - LIBRARY_ANCHOR_BYTES, hash = anchorHash(data, start);
                    if (!anchorSampled(hash)) continue;
                    let list = this.anchors.get(hash);
                    if (!list) this.anchors.set(hash, list = []);
                    list.push(r, start);
                }
            });
        }

        /** What the library offers for data[start, end): { bytes, record } or null. `wrong` marks bytes known wrong. */
        search(data, present, wrong, start, end, exclude) {
            if (start >= end || end > data.length) return null;
            const length = end - start;
            const isWrong = (index) => !!wrong && index < wrong.length && wrong[index] !== 0;
            let leftReach = 0, leftUsable = 0;
            while (leftUsable < LIBRARY_MAX_CONTEXT && leftReach < start && leftReach < 2 * LIBRARY_MAX_CONTEXT) {
                const at = start - 1 - leftReach;
                if (!isWrong(at)) { if (!libraryUsable(data, present, at)) break; leftUsable++; }
                leftReach++;
            }
            let rightReach = 0, rightUsable = 0;
            while (rightUsable < LIBRARY_MAX_CONTEXT && end + rightReach < data.length && rightReach < 2 * LIBRARY_MAX_CONTEXT) {
                const at = end + rightReach;
                if (!isWrong(at)) { if (!libraryUsable(data, present, at)) break; rightUsable++; }
                rightReach++;
            }
            if (leftUsable < LIBRARY_ANCHOR_BYTES || rightUsable < LIBRARY_ANCHOR_BYTES) return null;

            // Alignments any sampled anchor in either context proposes: the record, and where the hole would start
            const alignments = new Set();
            const propose = (from, to) => {
                for (let q = from; q + LIBRARY_ANCHOR_BYTES <= to; q++) {
                    const hash = anchorHash(data, q);
                    if (!anchorSampled(hash)) continue;
                    const list = this.anchors.get(hash);
                    if (!list) continue;
                    for (let k = 0; k < list.length; k += 2) {
                        if (list[k] === exclude) continue;
                        const refStart = list[k + 1] + start - q;
                        if (refStart >= 0) alignments.add(list[k] * 1048576 + refStart);
                    }
                }
            };
            propose(start - leftReach, start);
            propose(end, end + rightReach);

            const byFill = new Map();
            for (const alignment of alignments) {
                const recordIndex = Math.floor(alignment / 1048576), refStart = alignment - recordIndex * 1048576;
                const record = this.records[recordIndex], refEnd = refStart + length;
                if (refEnd > record.data.length) continue;
                let whole = true;
                for (let i = refStart; i < refEnd && whole; i++) whole = libraryUsable(record.data, record.present, i);
                if (!whole) continue;
                let left = 0, right = 0, leftSpan = 0, rightSpan = 0;
                while (leftSpan < leftReach && leftSpan < refStart) {
                    const at = start - 1 - leftSpan, there = refStart - 1 - leftSpan;
                    if (!isWrong(at)) {
                        if (!libraryUsable(record.data, record.present, there) || record.data[there] !== data[at]) break;
                        left++;
                    }
                    leftSpan++;
                }
                while (rightSpan < rightReach && refEnd + rightSpan < record.data.length) {
                    const at = end + rightSpan, there = refEnd + rightSpan;
                    if (!isWrong(at)) {
                        if (!libraryUsable(record.data, record.present, there) || record.data[there] !== data[at]) break;
                        right++;
                    }
                    rightSpan++;
                }
                if (left < LIBRARY_ANCHOR_BYTES || right < LIBRARY_ANCHOR_BYTES) continue;
                // A side that is padding, or one operand repeated, matches anywhere
                const distinctIn = (from, to) => {
                    const seen = new Set();
                    for (let i = from; i < to; i++) if (!isWrong(i)) seen.add(data[i]);
                    return seen.size;
                };
                if (distinctIn(start - leftSpan, start) < LIBRARY_MIN_DISTINCT || distinctIn(end, end + rightSpan) < LIBRARY_MIN_DISTINCT) continue;
                const bytes = record.data.slice(refStart, refEnd), key = bytes.join(',');
                if (!byFill.has(key)) byFill.set(key, { bytes, candidates: [] });
                byFill.get(key).candidates.push({ record: recordIndex, total: left + right });
            }
            if (!byFill.size) return null;

            let best = null, runnerUp = 0;
            const offers = [];
            for (const [key, { bytes, candidates }] of [...byFill].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
                const strongest = candidates.reduce((x, y) => (y.total > x.total ? y : x));
                const records = new Set(candidates.map((c) => c.record)).size;
                offers.push({ bytes, strongest, records });
                if (!best || strongest.total > best.strongest.total) {
                    if (best) runnerUp = Math.max(runnerUp, best.strongest.total);
                    best = { bytes, strongest, records };
                } else runnerUp = Math.max(runnerUp, strongest.total);
            }
            if (best.strongest.total < LIBRARY_TRUSTED_CONTEXT) return null;
            if (byFill.size > 1 && best.strongest.total < runnerUp + LIBRARY_PREFERENCE_MARGIN) {
                // One fill offered by far more records than any other is still the one sent
                const top = offers.reduce((x, y) => (y.records > x.records ? y : x));
                const next = Math.max(0, ...offers.filter((o) => o !== top).map((o) => o.records));
                const dominant = top.records >= LIBRARY_DOMINANT_MIN_RECORDS && top.records >= LIBRARY_DOMINANT_RATIO * next &&
                    top.strongest.total >= LIBRARY_DOMINANT_CONTEXT;
                if (!dominant) return null;
                best = top;
            }
            return { bytes: best.bytes, record: best.strongest.record };
        }
    }

    /** How the record was being read just before `offset`: 'text', 'pdi' or null. */
    const readStateBefore = (data, roles, offset) => {
        for (let i = Math.min(offset, roles.length); i-- > 0;) {
            const role = roles[i];
            if (role === ROLE_UNREAD || role === ROLE_TRANSPARENT) continue;
            if (role === ROLE_TEXT) return 'text';
            if (role === ROLE_PDI) return 'pdi';
            if (role === ROLE_CONTROL) {
                const byte = data[i] & 0x7F;
                return byte === 0x0E ? 'pdi' : byte === 0x0F ? 'text' : null;
            }
            return null;
        }
        return null;
    };
    const withOddParity = (byte) => (ODD_PARITY[byte & 0x7F] ? byte & 0x7F : (byte & 0x7F) | 0x80);
    const FLIP_MARGIN = 1.0;          // natural-log units per letter pair: the preferred reading is e times likelier

    /**
     * Rebuild what a recording lost of one record (naplps_reconstruct_record): bytes received failing parity are
     * replaced where the library vouches for what stood there, lost stretches are filled from the library, and a shift
     * the loss took is put back where the bytes after an unfilled stretch read far more like text than PDI data (or
     * the other way). Bytes that arrived passing parity are never changed. Returns { data, summary } or null.
     */
    const reconstructRecord = (data, present, library, self, model) => {
        const out = [...data], summary = { lost: 0, filled: 0, inferred: 0, corrupt: 0, corrected: 0 };
        const wrong = new Uint8Array(data.length);
        let anyWrong = false;
        for (let i = 0; i < data.length; i++) {
            if (libraryPresent(present, i) && data[i] !== 0 && !ODD_PARITY[data[i] & 0xFF]) { wrong[i] = 1; summary.corrupt++; anyWrong = true; }
        }
        for (let i = 0; anyWrong && i < data.length;) {
            if (!wrong[i]) { i++; continue; }
            let j = i;
            while (j < data.length && wrong[j]) j++;
            const answer = library.search(data, present, wrong, i, j, self);
            if (answer && answer.bytes.every((byte) => byte === 0 || ODD_PARITY[byte & 0xFF])) {
                for (let k = i; k < j; k++) out[k] = answer.bytes[k - i];
                summary.corrected += j - i;
            }
            i = j;
        }
        // JS-only: a lone byte failing parity that the library had nothing for is read as one bit flipped: of the
        // readings one bit away that pass parity, the one the recording's dialect clearly prefers between its
        // neighbors is taken, when it reads no worse to the grammar (NBC's "$8@", FIELD, received as "$(@", LINE,
        // which left its text in the wrong field and drew a line across the page)
        if (model && model.records && anyWrong) {
            for (let i = 1; i + 1 < out.length; i++) {
                if (!wrong[i] || wrong[i - 1] || wrong[i + 1] || ODD_PARITY[out[i] & 0xFF]) continue;
                if (!libraryPresent(present, i - 1) || !libraryPresent(present, i + 1)) continue;
                const roles = readRoles(out), role = roles[i] === ROLE_TEXT ? 'text' : roles[i] === ROLE_PDI ? 'pdi' : null;
                if (!role) continue;
                const from = Math.max(0, i - 2), count = Math.min(out.length, i + 3) - from;
                const scored = [];
                for (let bit = 0; bit < 8; bit++) {
                    const candidate = (out[i] ^ (1 << bit)) & 0xFF;
                    if (!ODD_PARITY[candidate] || (candidate & 0x7F) < 0x20 || (candidate & 0x7F) === 0x7F) continue;
                    const trial = out.slice(from, from + count);
                    trial[i - from] = candidate;
                    scored.push([role === 'text' ? model.textScore(trial, 0, count) : model.pdiScore(trial, 0, count), candidate]);
                }
                scored.sort((a, b) => b[0] - a[0]);
                if (!scored.length || (scored.length > 1 && scored[0][0] - scored[1][0] < FLIP_MARGIN)) continue;
                const trial = [...out];
                trial[i] = scored[0][1];
                const [severe, problems] = grammarProblems(trial), [baseSevere, baseProblems] = grammarProblems(out);
                if (severe > baseSevere || problems > baseProblems) continue;
                out[i] = scored[0][1];
                summary.corrected++;
            }
        }
        const holes = [];
        if (present && present.length) {
            for (let i = 0; i < data.length;) {
                if (libraryPresent(present, i)) { i++; continue; }
                let j = i;
                while (j < data.length && !libraryPresent(present, j)) j++;
                holes.push([i, j]);
                summary.lost += j - i;
                i = j;
            }
        }
        const filled = holes.map(([start, end]) => {
            const answer = library.search(data, present, null, start, end, self);
            if (!answer) return false;
            for (let k = start; k < end; k++) out[k] = answer.bytes[k - start];
            summary.filled += end - start;
            return true;
        });
        if (model && model.records) {
            let roles = null;
            holes.forEach(([start, end], h) => {
                if (filled[h] || start === 0) return;
                roles = roles || readRoles(out);
                const before = readStateBefore(out, roles, start);
                if (!before) return;
                let stop = end;
                while (stop < out.length && stop - end < DIALECT_WINDOW_BYTES && (out[stop] & 0x7F) >= 0x20) stop++;
                if (stop - end < SHIFT_EVIDENCE_BYTES) return;
                const text = model.textScore(out, end, stop - end), pdi = model.pdiScore(out, end, stop - end);
                const toText = before === 'pdi' && text - pdi >= SHIFT_MARGIN, toPdi = before === 'text' && pdi - text >= SHIFT_MARGIN;
                if (!toText && !toPdi) return;
                out[end - 1] = withOddParity(toText ? 0x0F : 0x0E);
                summary.inferred++;
                roles = null;
            });
        }
        if (!summary.corrected && !summary.filled && !summary.inferred) return { data: null, summary };
        return { data: out, summary };
    };

    /** Rebuild every presentation record from the recording's own records (decode-orc's "Reconstruct lost data"). */
    const reconstructRecords = (records) => {
        const library = new RecordLibrary(), model = new DialectModel(), index = new Map();
        for (const record of records) {
            if (!isPresentation(record.type) || !record.data?.length) continue;
            index.set(record, library.add({ data: record.data, present: record.present || [] }));
            model.learn(record.data, record.present || []);
        }
        library.build();
        for (const record of records) {
            record.rebuilt = null;
            record.reconstruction = null;
            if (!index.has(record)) continue;
            const { data, summary } = reconstructRecord(record.data, record.present || [], library, index.get(record), model);
            if (summary.lost || summary.corrupt) record.reconstruction = summary;
            if (data) record.rebuilt = data;
        }
    };

    /**
     * Run every presentation record into its page. `reconstruct` rebuilds lost and corrupt bytes from the
     * recording's other records first (the record's own data is left as recovered); `pace` sets the drawing speed:
     * 'classic' (the viewer's original fast, fixed time per figure), 'ttx650' (Norpak TTX 650), 'tu2000x'
     * (Panasonic TU-2000x) or 'off' (instant).
     */
    const TELETYPE_MIN_LINES = 21, TELETYPE_CHARACTER_SECONDS = 1 / 20;
    const isTeletypeText = (bytes) => {
        let lines = 0, printable = 0;
        for (const byte of bytes) {
            const code = byte & 0x7F;
            if (code === 0x0A) lines++;
            else if (code >= 0x20 && code < 0x7F) printable++;
            else if (code !== 0x0D && code !== 0x00) return false;
        }
        return lines >= TELETYPE_MIN_LINES && printable > 0;
    };

    const TELETYPE_COLUMNS = 40;
    const wrapTeletypeText = (bytes) => {
        const out = [];
        let line = [];
        const flush = () => {
            let rest = line;
            while (rest.length > TELETYPE_COLUMNS) {
                // The last space that leaves the line within the columns; none, and the word is cut at the edge
                let cut = -1;
                for (let i = TELETYPE_COLUMNS; i > 0; i--) if ((rest[i] & 0x7F) === 0x20) { cut = i; break; }
                if (cut <= 0) { out.push(...rest.slice(0, TELETYPE_COLUMNS), 0x0D, 0x0A); rest = rest.slice(TELETYPE_COLUMNS); continue; }
                out.push(...rest.slice(0, cut), 0x0D, 0x0A);
                rest = rest.slice(cut + 1);
            }
            out.push(...rest);
            line = [];
        };
        for (const byte of bytes) {
            const code = byte & 0x7F;
            if (code === 0x0D || code === 0x0A || code === 0x00) { flush(); out.push(byte); }
            else line.push(byte);
        }
        flush();
        return out;
    };

    const interpret = (records, grid = [256, 200], { font = null, reconstruct = true, pace = 'classic' } = {}) => {
        const interpreter = new Interpreter(grid, { font, pace }), supportRecords = new Map(), latestByAddress = new Map();
        if (reconstruct) reconstructRecords(records);
        else for (const record of records) { record.rebuilt = null; record.reconstruction = null; }
        const codeOf = (record) => record.rebuilt || record.data;
        for (const record of records) {
            // Salvaged fragments have no page number, so they neither continue nor are continued by a page
            if (!isPresentation(record.type) || record.identity_lost) continue;
            if (record.flags.support_record) supportRecords.set(record.channel, record);
            // The most-seen content of an address stands for it in More chains (contents are listed most-seen first)
            const addressKey = `${record.channel},${record.address}`;
            if (!latestByAddress.has(addressKey) || record.version !== latestByAddress.get(addressKey).version) latestByAddress.set(addressKey, record);
        }
        // "More" chains: which page continues which (explicit extension, or the +1 rule)
        const predecessor = new Map();
        // JS-only: an explicit link (the More extension) names the page that follows whichever edition of its page
        // carries it, so it is taken from every edition received, the most-seen first, not only the one standing for
        // the address (KLFY 1986-03-30: page 000's "Master Index coming up" edition, sent 38 times, links to 000000001,
        // which draws its headlines and index over it; a later edition seen once does not, and 000000001 was drawn
        // over that one, in its colors, unreadable)
        const explicitSeen = new Map(), EXPLICIT_LINK_MIN_SEEN = 3;
        for (const record of records) {
            if (!isPresentation(record.type) || record.identity_lost || !record.data?.length) continue;
            const successor = record.more_address;
            if (successor === NO_MORE || successor === null || successor === undefined || successor <= record.address) continue;
            // (an edition received less often than the one standing for its address is not trusted with it: a
            // damaged copy can read as a link to a neighbouring page)
            const standing = latestByAddress.get(`${record.channel},${record.address}`);
            if (standing && standing !== record && record.seen < Math.max(standing.seen, EXPLICIT_LINK_MIN_SEEN)) continue;
            const key = `${record.channel},${successor}`;
            if (!explicitSeen.has(key) || record.seen > explicitSeen.get(key)) { explicitSeen.set(key, record.seen); predecessor.set(key, record); }
        }
        for (const record of latestByAddress.values()) {
            let successor = record.more_address;
            if (successor === NO_MORE) continue;                   // designated elsewhere: the More flag is not used
            if (successor === null || successor === undefined) {
                if (!record.flags.more) continue;
                successor = nextPageAddress(record.address);
                if (successor === null) continue;
            }
            // Only forward links continue a chain (decode-orc PR #328)
            if (successor <= record.address) continue;
            if (explicitSeen.has(`${record.channel},${successor}`)) continue;
            predecessor.set(`${record.channel},${successor}`, record);
        }
        // A sub-page (address not ending in 00) that no page continues is drawn over the nearest lower page
        // of its group, as a receiver showed it (Teletext Rescue 1.2; CBS 1992 page 402 after 401)
        for (const record of latestByAddress.values()) {
            const key = `${record.channel},${record.address}`;
            if (record.address % 256 === 0 || predecessor.has(key)) continue;
            const group = Math.floor(record.address / 256);
            let best = null;
            for (const other of latestByAddress.values()) {
                if (other.channel === record.channel && other.address < record.address &&
                    Math.floor(other.address / 256) === group && (!best || other.address > best.address)) best = other;
            }
            if (best) predecessor.set(key, best);
        }
        for (const record of records) {
            record.page = null;
            record.chain_base = record.address;
            record.chain_pos = 0;
            record.text = '';
            if (!isPresentation(record.type) || !record.data?.length) continue;
            let earlierPages = [], address = record.address, isRing = false;
            const visited = new Set([record.address]);
            while (!record.identity_lost && predecessor.has(`${record.channel},${address}`)) {
                const previous = predecessor.get(`${record.channel},${address}`);
                if (visited.has(previous.address)) { isRing = true; break; }
                visited.add(previous.address);
                earlierPages.unshift(previous);
                address = previous.address;
            }
            if (isRing) {                                    // a closed loop: start from its lowest address
                let base = record.address, baseIndex = 0;
                earlierPages.forEach((page, i) => { if (page.address < base) { base = page.address; baseIndex = i; } });
                earlierPages = base === record.address ? [] : earlierPages.slice(baseIndex);
                address = base;
            }
            record.chain_base = address;
            record.chain_pos = earlierPages.length;
            const needsSupport = record.flags.support_needed || earlierPages.some((page) => page.flags.support_needed);
            const isCaption = record.flags.caption || earlierPages.some((page) => page.flags.caption);
            interpreter.resetDecoder();
            if (needsSupport && !record.flags.support_record && supportRecords.has(record.channel)) {
                interpreter.run(codeOf(supportRecords.get(record.channel)));
            }
            if (isCaption) interpreter.applyCaptionState();
            let keepDisplay = false;
            for (const page of earlierPages) { interpreter.run(codeOf(page), keepDisplay); keepDisplay = true; }
            // JS-only: a record that is nothing but lines of plain text, more than the screen holds (the affiliate
            // messages CBS sent its stations: KWTV 1985-10-22's 000100000, 75 lines), is shown as a terminal shows it,
            // scrolling (SCROLL ON) instead of piling every line after the twentieth into the last row
            interpreter.scrollText = !!record.message || isTeletypeText(codeOf(record));
            // Its lines were written for a wider printer (70 columns and more): they are broken between words at the
            // screen's 40 columns, as a terminal with word wrap would, not mid-word ("WI / LL")
            record.page = interpreter.run(interpreter.scrollText ? wrapTeletypeText(codeOf(record)) : codeOf(record), keepDisplay);
            interpreter.scrollText = false;
            record.text = pageText(record.page);
            record.linked_keys = record.flags.support_record ? 0 : interpreter.linkedKeys;
            record.reveal_keys = record.flags.support_record ? [] : interpreter.transmitKeys;
            // How the page was drawn, so its keys can be played over it again (playKeys, revealPage)
            record.play_setup = record.linked_keys || record.reveal_keys.length ? {
                support: needsSupport && !record.flags.support_record && supportRecords.has(record.channel)
                    ? codeOf(supportRecords.get(record.channel)) : null,
                caption: isCaption, earlier: earlierPages.map(codeOf), code: codeOf(record)
            } : null;
        }
        return records;
    };

    /**
     * The page `record` as it stands after the digit `keys` are pressed in turn (an empty list redraws it as sent);
     * only a page with linked keys (record.linked_keys) answers them. Returns a page for a Player.
     */
    const playKeys = (record, keys, grid = [256, 200], { font = null, pace = 'classic' } = {}) => {
        const setup = record.play_setup;
        if (!setup) return record.page;
        const interpreter = new Interpreter(grid, { font, pace });
        interpreter.resetDecoder();
        if (setup.support) interpreter.run(setup.support);
        if (setup.caption) interpreter.applyCaptionState();
        let keepDisplay = false;
        for (const code of setup.earlier) { interpreter.run(code, keepDisplay); keepDisplay = true; }
        let page = interpreter.run(setup.code, keepDisplay);
        // Every key but the last is played out at once: only the last one's drawing is seen being drawn
        for (const key of keys) page = interpreter.pressKey(key);
        return page;
    };
    /**
     * The page `record` with what it keeps for the viewer's REVEAL key shown: its transmit macros (DEFT) run over the
     * page as sent, the one named "R" alone where it has one. Returns a page for a Player, or null where it keeps none.
     */
    const revealPage = (record, grid = [256, 200], { font = null, pace = 'classic' } = {}) => {
        const setup = record.play_setup, keys = record.reveal_keys || [];
        if (!setup || !keys.length) return null;
        const interpreter = new Interpreter(grid, { font, pace });
        interpreter.resetDecoder();
        if (setup.support) interpreter.run(setup.support);
        if (setup.caption) interpreter.applyCaptionState();
        let keepDisplay = false;
        for (const code of setup.earlier) { interpreter.run(code, keepDisplay); keepDisplay = true; }
        let page = interpreter.run(setup.code, keepDisplay);
        for (const code of keys.includes(0x52) ? [0x52] : keys) page = interpreter.pressTransmit(code);
        return page;
    };
    /** Whether a page keeps something for the REVEAL key. */
    const hasReveal = (record) => !!(record.reveal_keys && record.reveal_keys.length);
    /** The digits a page answers, ascending. */
    const linkedDigits = (record) => [...Array(10).keys()].filter((key) => (record.linked_keys || 0) & (1 << key));

    const editionSuffix = (record, separator) => (record.edition > 1 ? `${separator}${record.edition}` : '');
    const recordLabel = (record) => `${toHex(record.channel, 3)}/${record.addr_text} v${record.version}${editionSuffix(record, ' e')}`;
    const recordName = (record) => `${toHex(record.channel, 3)}-${record.addr_text}-v${record.version}${editionSuffix(record, '-e')}`;
    const FLAG_LABELS = [['caption', 'captions'], ['cyclic', 'cyclic'], ['priority', 'priority'], ['alarm', 'alarm'],
    ['update', 'update'], ['support_record', 'support'], ['support_needed', 'needs support'],
    ['index', 'index'], ['more', 'more']];
    const flagsText = (record) => FLAG_LABELS.filter(([flag]) => record.flags[flag]).map(([, label]) => label).join(', ');

    return {
        readT33, fillFromReferences, interpret, interpretCaptions, Player, Interpreter, pageText, pageSVG, playKeys, linkedDigits, revealPage, hasReveal,
        decoderFonts: () => loadDecoderFonts(), recordLabel, recordName, flagsText,
        addressText, isPresentation, rgb: colorToRgb, DEFAULT_MAP, DISPLAY_H: DISPLAY_HEIGHT,
        GRIDS: { '256 × 200 (receiver)': [256, 200], '512 × 400': [512, 400], '768 × 600': [768, 600] },
        _internal: { decodePacket, Catalog, Surface, Rasteriser, drawPrimitive, arcPolyline: arcToPolyline }
    };
});