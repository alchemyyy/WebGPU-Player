import { EncodedPacket, InputVideoTrack, type Input } from 'mediabunny';

import { splitAnnexBNALUnits, splitLengthPrefixedNALUnits, type NALUnitLengthSize } from '../NALUnitFraming';

// Chromium on macOS takes a key packet's PPS into the decoder's format description and sends a later PPS in band only when its bytes differ from the last.
// VideoToolbox keeps decoding with the PPS it last read in band, so where a key packet changes the PPS back and the next packet repeats it,
// that packet decodes with the old one and fails. A key packet's PPS that differs in its trailing bytes makes Chromium send the next one.

const NAL_UNIT_TYPE_MASK = 0x1F;
const PPS_NAL_UNIT_TYPE = 8;
// A cabac_zero_word with its emulation prevention byte: decoders ignore it after the RBSP, and unlike a zero byte it survives Annex B framing
const PPS_TRAILER: readonly number[] = [ 0x00, 0x00, 0x03 ];
const ANNEX_B_START_CODE: readonly number[] = [ 0x00, 0x00, 0x00, 0x01 ];
const AVCC_LENGTH_SIZE_OFFSET = 4;
const AVCC_LENGTH_SIZE_MASK = 0x03;
const NAL_UNIT_SUBJECT = 'H.264 access unit';

const PACKET_RETRIEVAL_METHODS: ReadonlySet<string | symbol> = new Set([
    'getFirstPacket',
    'getKeyPacket',
    'getNextKeyPacket',
    'getNextPacket',
    'getPacket'
]);

/** How a track frames its NAL units: the byte length of their length prefixes, or null for Annex B start codes. */
type NALUnitFraming = NALUnitLengthSize | null;

type PacketRetrievalResult = Readonly<{ packet: EncodedPacket | null, provisional: boolean }>;
type PacketRetrievalResultValue = { set: (result: PacketRetrievalResult) => void };
type PacketRetrieval = (result: PacketRetrievalResultValue, ...values: unknown[]) => unknown;
/** Mediabunny's internal packet clone, which keeps where the demuxer finds the packet again. */
type InternalPacketClone = (options: Readonly<{ data: Uint8Array }>) => EncodedPacket;
type InputVideoTrackConstructor = new (input: Input, backing: object) => InputVideoTrack;

function readNALUnitFraming(description: AllowSharedBufferSource | undefined): NALUnitFraming {
    if (description === undefined) {
        return null;
    }
    const configurationRecord = ArrayBuffer.isView(description) ?
        new Uint8Array(description.buffer, description.byteOffset, description.byteLength) :
        new Uint8Array(description);
    return (configurationRecord[AVCC_LENGTH_SIZE_OFFSET] & AVCC_LENGTH_SIZE_MASK) + 1 as NALUnitLengthSize;
}

function isPPS(nalUnit: Uint8Array): boolean {
    return (nalUnit[0] & NAL_UNIT_TYPE_MASK) === PPS_NAL_UNIT_TYPE;
}

function createNALUnitPrefix(byteLength: number, framing: NALUnitFraming): readonly number[] {
    if (framing === null) {
        return ANNEX_B_START_CODE;
    }
    return Array.from({ length: framing }, (_: unknown, index: number): number => Math.floor(byteLength / (256 ** (framing - 1 - index))) % 256);
}

/** Returns an access unit with a trailer after each PPS, or the access unit itself when it has none or its framing is malformed. */
export function appendH264PPSTrailers(accessUnit: Uint8Array, framing: NALUnitFraming): Uint8Array {
    let nalUnits: Uint8Array[];
    try {
        nalUnits = framing === null ?
            splitAnnexBNALUnits(accessUnit, NAL_UNIT_SUBJECT) :
            splitLengthPrefixedNALUnits(accessUnit, framing, NAL_UNIT_SUBJECT);
    } catch {
        // The browser's decoder judges a malformed packet
        return accessUnit;
    }
    if (!nalUnits.some(isPPS)) {
        return accessUnit;
    }

    const parts = nalUnits.flatMap((nalUnit: Uint8Array): ArrayLike<number>[] => {
        const trailer = isPPS(nalUnit) ? PPS_TRAILER : [];
        return [ createNALUnitPrefix(nalUnit.byteLength + trailer.length, framing), nalUnit, trailer ];
    });
    const output = new Uint8Array(parts.reduce((byteLength: number, part: ArrayLike<number>): number => byteLength + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        output.set(part, offset);
        offset += part.length;
    }
    return output;
}

/**
 * Returns a track whose key packets carry a trailer after each PPS, so Chromium on macOS sends VideoToolbox the PPS that follows a key packet.
 * Mediabunny's InputVideoTrack reads packets through its internal backing, so the replacement is contained here; the track itself when that backing or its packet clone differs.
 */
export function createH264KeyPacketPPSTrack(track: InputVideoTrack, description: AllowSharedBufferSource | undefined): InputVideoTrack {
    const backing = (track as unknown as { _backing?: unknown })._backing;
    const cloneInternal = (EncodedPacket.prototype as unknown as { _cloneInternal?: InternalPacketClone })._cloneInternal;
    if (typeof backing !== 'object' || backing === null || typeof cloneInternal !== 'function') {
        return track;
    }

    const framing = readNALUnitFraming(description);
    const rewriteResult = (result: PacketRetrievalResult): PacketRetrievalResult => {
        const packet = result.packet;
        if (packet?.type !== 'key' || packet.isMetadataOnly) {
            return result;
        }
        const data = appendH264PPSTrailers(packet.data, framing);
        return data === packet.data ? result : { ...result, packet: cloneInternal.call(packet, { data }) };
    };
    const rewritingBacking = new Proxy(backing, {
        get(target: object, property: string | symbol): unknown {
            const value: unknown = Reflect.get(target, property, target);
            if (typeof value !== 'function') {
                return value;
            }
            const method = value.bind(target) as PacketRetrieval;
            if (!PACKET_RETRIEVAL_METHODS.has(property)) {
                return method;
            }
            return (result: PacketRetrievalResultValue, ...values: unknown[]): unknown => method(
                { set: (retrieved: PacketRetrievalResult): void => result.set(rewriteResult(retrieved)) },
                ...values
            );
        }
    });
    return new (InputVideoTrack as unknown as InputVideoTrackConstructor)(track.input, rewritingBacking);
}
