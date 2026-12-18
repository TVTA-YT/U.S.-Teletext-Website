"use strict";

// Everything else is kept inside, so its names can't clash with the editor's or the decoder's
const T34Decode = (() => {

    const T34_PACKET_LENGTH = 34;
    const T34_HAMMING = [0x15, 0x02, 0x49, 0x5e, 0x64, 0x73, 0x38, 0x2f, 0xd0, 0xc7, 0x8c, 0x9b, 0xa1, 0xb6, 0xfd, 0xea];

    // Every possible received byte: the 4-bit value, or -1 when it has two or more bit errors
    const T34_HAMMING_DECODE = (() => {
        const table = new Int8Array(256).fill(-1);
        T34_HAMMING.forEach((code, value) => {
            for (let bit = 0; bit < 8; bit++) if (table[code ^ (1 << bit)] < 0) table[code ^ (1 << bit)] = value;
            table[code] = value;
        });
        return table;
    })();
    const t34Ham = byteValue => T34_HAMMING_DECODE[byteValue];

    const T34_EXTENSION_ROWS = new Map([[1, 0], [4, 4], [8, 8], [12, 12], [16, 16], [20, 20]]);   // extension packet row -> first row it carries
    const T34_SPACE = 0x20;                       // already has odd parity
    const SHARED_EXTENSION_ROW = 20;
    const SHARED_LAST_EXTENSION_ROW = 21;         // carries columns 31-39 for rows 18 and 19
    const SHARED_FILLER_COLUMN = 0;               // filler on such a magazine's rows; on its headers it's column 8
    const SHARED_FIRST_ROW_SHARE = 0.7;           // share of a magazine's row-20 packets whose first byte is a first row (0, 3 ... 15)
    const SHARED_RATIO = 3;                       // row 20 at least this many times as common as rows 19 and 21
    const CARRIER_HEADER_SHARE = 0.05;            // a carrier's headers are under this share of its extension rows
    const CARRIER_MIN_PACKETS = 50;
    const LAST_BYTE_DAMAGED_RATE = 0.02;          // the last byte fails parity at least this often...
    const LAST_BYTE_DAMAGED_RATIO = 10;           // ...and this many times as often as the bytes before it
    const T34_AGREEMENT = 0.1;                    // share of characters that may differ between two copies of a row
    const T34_AGREEING_ROWS = 0.75;               // share of rows both received that must match for two transmissions to be the same page

    const hasOddParityByte = byteValue => {
        let bits = 0;
        for (let value = byteValue; value; value >>= 1) bits += value & 1;
        return bits % 2 === 1;
    };
    const withOddParity = value => {
        value &= 0x7f;
        return hasOddParityByte(value) ? value : value | 0x80;
    };

    function t34CharacterClass(value) {
        value &= 0x7f;
        if (value >= 0x30 && value <= 0x39) return "digit";
        if (value >= 0x41 && value <= 0x5a) return "upper";
        if (value >= 0x61 && value <= 0x7a) return "lower";
        if (value === 0x20) return "space";
        if (value < 0x20) return "control";
        if (value >= 0x21 && value <= 0x3f) return "punctuation";
        return "other";
    }

    // & A damaged last byte that arrived as a control code: keep its low five bits and choose bits 5 and 6 from the characters beside it
    function repairLastByte(received, previous, following) {
        if ((received & 0x7f) >= 0x20) return received;
        const low = received & 0x1f;
        const candidates = [low | 0x20, low | 0x40, low | 0x60];   // in order of preference when tied
        const neighbors = [[previous, 2], [following, 1]].filter(([value]) => value !== null && value !== undefined);
        const score = candidate => {
            const kind = t34CharacterClass(candidate);
            let total = 0;
            for (const [value, weight] of neighbors) {
                const neighbor = t34CharacterClass(value);
                if (kind === "digit" && (neighbor === "digit" || neighbor === "punctuation")) total += weight;
                else if (kind === neighbor && (kind === "upper" || kind === "lower")) total += weight;
                else if (kind === "punctuation" && neighbor === "digit") total += weight / 4;
            }
            return total;
        };
        let best = candidates[0];
        for (const candidate of candidates) if (score(candidate) > score(best)) best = candidate;
        return score(best) >= 1 ? withOddParity(best) : received;
    }

    const bytesKey = bytes => String.fromCharCode(...bytes);

    // ! Main: T34 bytes in, { t42, messages, stats } out
    // * options.keepSquashedMagazine4: in a squashed capture, keep columns 31-39 that match another transmission of their page
    function convertT34ToT42(fileBytes, options = {}) {
        const packetCount = Math.floor(fileBytes.length / T34_PACKET_LENGTH);
        const packets = [];
        const addresses = [];
        for (let index = 0; index < packetCount; index++) {
            const packet = fileBytes.subarray(index * T34_PACKET_LENGTH, (index + 1) * T34_PACKET_LENGTH);
            packets.push(packet);
            const first = t34Ham(packet[0]);
            const second = t34Ham(packet[1]);
            addresses.push(first < 0 || second < 0 ? null : { magazine: (first & 7) || 8, row: (first >> 3) | (second << 1) });
        }

        const counts = new Map();
        const count = (magazine, row) => counts.get(magazine * 32 + row) ?? 0;
        addresses.forEach(address => { if (address) counts.set(address.magazine * 32 + address.row, count(address.magazine, address.row) + 1); });

        // Which magazines carry another's extension packets (magazine M's are on M+4, wrapping round)
        const wrap = magazine => (magazine + 4 - 1) % 8 + 1;
        const carrier = new Map();
        for (let magazine = 1; magazine <= 8; magazine++) {
            const other = wrap(magazine);
            let extensionCount = 0;
            for (const row of T34_EXTENSION_ROWS.keys()) extensionCount += count(other, row);
            const hasPages = count(magazine, 0) >= CARRIER_MIN_PACKETS;
            carrier.set(other, hasPages && extensionCount >= CARRIER_MIN_PACKETS && count(other, 0) < extensionCount * CARRIER_HEADER_SHARE);
        }

        // Magazines whose extension packets are labeled as their own row 20 (1. above)
        const firstRows = new Map();
        packets.forEach((packet, index) => {
            const address = addresses[index];
            if (!address || address.row !== SHARED_EXTENSION_ROW) return;
            const votes = firstRows.get(address.magazine) ?? { yes: 0, no: 0 };
            if ([0, 3, 6, 9, 12, 15].includes(t34Ham(packet[2]))) votes.yes++;
            else votes.no++;
            firstRows.set(address.magazine, votes);
        });
        const sharedMagazines = new Set();
        for (let magazine = 1; magazine <= 8; magazine++) {
            const neighbors = Math.max(count(magazine, 19), count(magazine, 21), 1);
            const votes = firstRows.get(magazine) ?? { yes: 0, no: 0 };
            if (!carrier.get(magazine) && !carrier.get(wrap(magazine)) && count(magazine, 0) > 0
                && count(magazine, SHARED_EXTENSION_ROW) >= CARRIER_MIN_PACKETS
                && count(magazine, SHARED_EXTENSION_ROW) >= neighbors * SHARED_RATIO
                && votes.yes >= (votes.yes + votes.no) * SHARED_FIRST_ROW_SHARE) sharedMagazines.add(magazine);
        }

        // Captures whose packets lose their last byte's top bits (3. above)
        const failures = new Array(T34_PACKET_LENGTH).fill(0);
        let checked = 0;
        packets.forEach((packet, index) => {
            const address = addresses[index];
            if (!address || address.row === 0 || address.row > 23 || sharedMagazines.has(address.magazine)) return;
            checked++;
            for (let position = 3; position < T34_PACKET_LENGTH; position++) if (!hasOddParityByte(packet[position])) failures[position]++;
        });
        const lastRate = failures[33] / Math.max(checked, 1);
        let otherFailures = 0;
        for (let position = 3; position < 33; position++) otherFailures += failures[position];
        const otherRate = otherFailures / Math.max(checked * 30, 1);
        const lastByteDamaged = lastRate >= LAST_BYTE_DAMAGED_RATE && lastRate >= otherRate * LAST_BYTE_DAMAGED_RATIO;

        // Squashed captures: a row-20 payload repeated within a transmission, with a copy out of its place, is a blend
        const fitsPosition = (firstRow, lastRow) => {
            if (firstRow < 0 || firstRow % 3 || firstRow > 15) return false;
            const group = firstRow / 3;
            return 3 * group - 1 <= lastRow && lastRow <= 3 * group + 2;
        };
        const repeated = new Set();
        for (const sharedMagazine of sharedMagazines) {
            let copies = new Map();
            let lastRow = 0;
            const closeTransmission = () => {
                for (const [payload, fits] of copies) if (fits.length > 1 && !fits.every(Boolean)) repeated.add(payload);
            };
            packets.forEach((packet, index) => {
                const address = addresses[index];
                if (!address || address.magazine !== sharedMagazine) return;
                if (address.row === 0) {
                    closeTransmission();
                    copies = new Map();
                    lastRow = 0;
                } else if (address.row === SHARED_EXTENSION_ROW) {
                    const payload = bytesKey(packet.subarray(2, 34));
                    if (!copies.has(payload)) copies.set(payload, []);
                    copies.get(payload).push(fitsPosition(t34Ham(packet[2]), lastRow));
                } else if (address.row <= 23) {
                    lastRow = address.row;
                }
            });
            closeTransmission();
        }

        const output = [];               // T42 packets in arrival order
        const transmissions = [];        // { key, magazine, rows: Map(row -> output index), ext: Map(row -> bytes) }
        const current = new Map();       // magazine -> transmission being received
        const sharedState = new Map();   // magazine -> { lastRow, lastGroup }
        let sharedUsed = 0;
        let sharedDropped = 0;
        let blendedDropped = 0;

        packets.forEach((packet, index) => {
            const address = addresses[index];
            if (!address) return;
            const { magazine, row } = address;
            const body = packet.subarray(2, 34);

            // Extension packets on a carrier magazine
            if (carrier.get(magazine)) {
                if (T34_EXTENSION_ROWS.has(row)) {
                    const target = wrap(magazine);
                    if (current.has(target)) {
                        const firstRow = T34_EXTENSION_ROWS.get(row);
                        for (let group = 0; group < 4; group++) current.get(target).ext.set(firstRow + group, body.slice(group * 8, group * 8 + 8));
                    }
                }
                return;
            }

            // "Row 21": columns 31-39 for rows 18 and 19
            if (sharedMagazines.has(magazine) && row === SHARED_LAST_EXTENSION_ROW) {
                if (current.has(magazine)) {
                    const lastRow = sharedState.get(magazine)?.lastRow ?? 0;
                    const firstRow = t34Ham(body[0]);
                    if (firstRow === 18 % 16 || (firstRow < 0 && (lastRow === 18 || lastRow === 19))) {
                        for (let offset = 0; offset < 2; offset++) current.get(magazine).ext.set(18 + offset, body.slice(1 + offset * 10, 10 + offset * 10));
                        sharedUsed++;
                    } else {
                        sharedDropped++;
                    }
                }
                return;
            }

            // Extension packets labeled as row 20: group from the rows received so far
            if (sharedMagazines.has(magazine) && row === SHARED_EXTENSION_ROW) {
                if (repeated.has(bytesKey(body))) {
                    blendedDropped++;
                } else if (current.has(magazine)) {
                    const { lastRow, lastGroup } = sharedState.get(magazine) ?? { lastRow: 0, lastGroup: -1 };
                    const firstRow = t34Ham(body[0]);
                    let group = null;
                    if (firstRow >= 0 && firstRow % 3 === 0 && firstRow <= 15) {
                        const candidate = firstRow / 3;
                        if (candidate > lastGroup && 3 * candidate - 1 <= lastRow && lastRow <= 3 * candidate + 2) group = candidate;
                    } else if (lastRow >= 2 && (lastRow - 2) % 3 === 0 && (lastRow - 2) / 3 > lastGroup) {
                        group = Math.min(5, (lastRow - 2) / 3);
                    }
                    if (group !== null) {
                        sharedState.set(magazine, { lastRow, lastGroup: group });
                        for (let offset = 0; offset < 3; offset++) current.get(magazine).ext.set(group * 3 + offset, body.slice(1 + offset * 10, 10 + offset * 10));
                        sharedUsed++;
                    } else {
                        sharedDropped++;
                    }
                }
                return;
            }

            if (row > 24) return;

            // Address bytes are written cleanly, so a corrected bit error can't make the decoder read another row
            const packet42 = new Uint8Array(42).fill(T34_SPACE);
            packet42[0] = T34_HAMMING[(magazine & 7) | ((row & 1) << 3)];
            packet42[1] = T34_HAMMING[row >> 1];
            packet42.set(body, 2);
            if (row === 0) {
                const control = Array.from(body.subarray(0, 6), t34Ham);
                const key = control.includes(-1) ? null : `${magazine}:${control.join(",")}`;
                const transmission = { key, magazine, rows: new Map([[0, output.length]]), ext: new Map() };
                current.set(magazine, transmission);
                transmissions.push(transmission);
                sharedState.set(magazine, { lastRow: 0, lastGroup: -1 });
            } else if (current.has(magazine)) {
                const transmission = current.get(magazine);
                if (!transmission.rows.has(row)) transmission.rows.set(row, output.length);
                if (sharedState.has(magazine)) sharedState.set(magazine, { ...sharedState.get(magazine), lastRow: row });
            }
            if (sharedMagazines.has(magazine)) packet42[2 + (row === 0 ? 8 : SHARED_FILLER_COLUMN)] = T34_SPACE;
            output.push(packet42);
        });

        const close = (first, second) => {
            let pairs = 0;
            let differences = 0;
            const length = Math.min(first.length, second.length);
            for (let position = 0; position < length; position++) {
                const a = first[position] & 0x7f;
                const b = second[position] & 0x7f;
                if (a === 0x20 && b === 0x20) continue;
                pairs++;
                if (a !== b) differences++;
            }
            return differences <= Math.max(2, pairs * T34_AGREEMENT);
        };

        // A squashed capture: most row-20 packets were blends, so the rest can't be trusted either
        const squashed = sharedMagazines.size > 0 && blendedDropped > sharedUsed;
        let squashedRowsLeftOut = 0;
        if (squashed) {
            const samePage = new Map();
            for (const transmission of transmissions) {
                if (transmission.key && sharedMagazines.has(transmission.magazine)) {
                    if (!samePage.has(transmission.key)) samePage.set(transmission.key, []);
                    samePage.get(transmission.key).push(transmission);
                }
            }
            for (const transmission of transmissions) {
                if (!sharedMagazines.has(transmission.magazine)) continue;
                for (const [row, columns] of [...transmission.ext]) {
                    if (columns.length !== 9) continue;
                    const keep = Boolean(options.keepSquashedMagazine4 && transmission.key
                        && (samePage.get(transmission.key) ?? []).some(other => other !== transmission && other.ext.has(row) && close(other.ext.get(row), columns)));
                    if (!keep) {
                        transmission.ext.delete(row);
                        squashedRowsLeftOut++;
                    }
                }
            }
        }

        // Rows without columns 32-39 in their own transmission take them from the nearest agreeing transmission of the same page (2. above)
        const byKey = new Map();
        transmissions.forEach((transmission, index) => {
            if (!transmission.key) return;
            if (!byKey.has(transmission.key)) byKey.set(transmission.key, []);
            byKey.get(transmission.key).push(index);
        });
        const agree = (first, second) => {
            const sharedRows = [...first.rows.keys()].filter(row => row > 0 && second.rows.has(row));
            if (!sharedRows.length) return false;
            const matching = sharedRows.filter(row => close(output[first.rows.get(row)].subarray(2, 34), output[second.rows.get(row)].subarray(2, 34))).length;
            if (matching < sharedRows.length * T34_AGREEING_ROWS) return false;
            const sharedExt = [...first.ext.keys()].filter(row => second.ext.has(row));
            return sharedExt.filter(row => close(first.ext.get(row), second.ext.get(row))).length >= sharedExt.length * T34_AGREEING_ROWS;
        };
        // For each page and row, the transmissions (in arrival order) that have that row's columns, so the nearest can be found without
        // going through every transmission of a page that has hundreds
        const holders = new Map();   // key -> Map(row -> sorted transmission indexes)
        const holdersOf = (key, row) => {
            if (!holders.has(key)) holders.set(key, new Map());
            const rows = holders.get(key);
            if (!rows.has(row)) rows.set(row, []);
            return rows.get(row);
        };
        transmissions.forEach((transmission, index) => {
            if (transmission.key) for (const row of transmission.ext.keys()) holdersOf(transmission.key, row).push(index);
        });
        const insertSorted = (list, value) => {
            let low = 0;
            let high = list.length;
            while (low < high) {
                const middle = (low + high) >> 1;
                if (list[middle] < value) low = middle + 1;
                else high = middle;
            }
            list.splice(low, 0, value);
            return low;
        };

        let borrowed = 0;
        transmissions.forEach((transmission, index) => {
            if (!transmission.key) return;
            const missing = [...transmission.rows.keys()].filter(row => !transmission.ext.has(row));
            if (!missing.length) return;
            const agreement = new Map();
            for (const row of missing) {
                const list = holdersOf(transmission.key, row);
                if (!list.length) continue;
                // Walk outward from this transmission, nearest first (the earlier one first when two are as near)
                let low = 0;
                let high = list.length;
                while (low < high) {
                    const middle = (low + high) >> 1;
                    if (list[middle] < index) low = middle + 1;
                    else high = middle;
                }
                let before = low - 1;
                let after = low;
                while (before >= 0 || after < list.length) {
                    let other;
                    if (after >= list.length || (before >= 0 && index - list[before] <= list[after] - index)) other = list[before--];
                    else other = list[after++];
                    if (other === index) continue;
                    if (!agreement.has(other)) agreement.set(other, agree(transmission, transmissions[other]));
                    if (agreement.get(other)) {
                        transmission.ext.set(row, transmissions[other].ext.get(row));
                        insertSorted(list, index);
                        borrowed++;
                        break;
                    }
                }
            }
        });

        // Put columns 31/32-39 in place, then repair damaged last bytes
        const lastBytes = [];
        for (const transmission of transmissions) {
            for (const [row, outputIndex] of transmission.rows) {
                const packet42 = output[outputIndex];
                const extension = transmission.ext.get(row);
                // Column 31 of a row-20-format magazine's own packet is filler; the real one comes with the extension packet
                if (sharedMagazines.has(transmission.magazine) && !extension) packet42[2 + 31] = T34_SPACE;
                if (extension) packet42.set(extension, 2 + 40 - extension.length);   // 8 bytes: columns 32-39; 9 bytes: columns 31-39

                if (lastByteDamaged) {
                    if (row % 4 === 3 && extension && extension.length === 8) lastBytes.push([outputIndex, 39, packet42[2 + 38], null]);
                    if (!sharedMagazines.has(transmission.magazine)) lastBytes.push([outputIndex, 31, packet42[2 + 30], extension ? packet42[2 + 32] : null]);
                }
            }
        }
        let repairedBytes = 0;
        for (const [outputIndex, column, previous, following] of lastBytes) {
            const packet42 = output[outputIndex];
            const repaired = repairLastByte(packet42[2 + column], previous, following);
            if (repaired !== packet42[2 + column]) {
                packet42[2 + column] = repaired;
                repairedBytes++;
            }
        }

        const t42 = new Uint8Array(output.length * 42);
        output.forEach((packet42, index) => t42.set(packet42, index * 42));

        // What was done, for the status line
        const messages = [];
        const shared = [...sharedMagazines].sort().join(", ");
        if (sharedMagazines.size) messages.push(`Magazine ${shared}: columns 31-39 came as "row 20" packets (${sharedUsed} used, ${sharedDropped} left out).`);
        if (blendedDropped) messages.push(`${blendedDropped} of those were blends from squashing; export the capture again from Decode-Orc without squashing to get them.`);
        if (squashed) messages.push(options.keepSquashedMagazine4
            ? "Kept columns 31-39 only where they match another transmission of their page; some may be junk."
            : `Columns 31-39 of magazine ${shared} were left out (${squashedRowsLeftOut} rows): in a squashed capture even the packets that got through can be blends.`);
        if (lastByteDamaged) messages.push(`The last byte of each packet came through damaged (${(lastRate * 100).toFixed(1)}% fail parity); ${repairedBytes} were repaired from the characters beside them.`);
        if (borrowed) messages.push(`${borrowed} rows took columns 32-39 from another transmission of their page.`);

        return {
            t42,
            messages,
            stats: {
                packets: packetCount, output: output.length, carriers: [...carrier].filter(([, isCarrier]) => isCarrier).map(([magazine]) => magazine),
                sharedMagazines: [...sharedMagazines], sharedUsed, sharedDropped, blendedDropped, squashed, squashedRowsLeftOut,
                lastByteDamaged, lastRate, repairedBytes, borrowed
            }
        };
    }

    return { convertT34ToT42, version: 1 };
})();

// The two names the editor uses
const convertT34ToT42 = T34Decode.convertT34ToT42;
const T34_DECODE_VERSION = T34Decode.version;   // the editor checks this to make sure it isn't paired with an older copy of this file