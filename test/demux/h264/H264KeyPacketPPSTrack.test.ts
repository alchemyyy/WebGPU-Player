// @vitest-environment node

import { ALL_FORMATS, BufferSource, Input, PacketCursor, PacketReader, type EncodedPacket, type InputVideoTrack } from 'mediabunny';
import { describe, expect, it } from 'vitest';

import { appendH264PPSTrailers, createH264KeyPacketPPSTrack } from 'webgpu-player/demux/h264/H264KeyPacketPPSTrack';

import { concatenate } from '../../helpers/byteArrays';
import { createVideoTrackMatroska } from '../../helpers/matroskaElements';

const SPS = new Uint8Array([ 0x67, 0x64, 0x00, 0x29, 0xAC ]);
const PPS = new Uint8Array([ 0x68, 0xEE, 0x3C, 0x80 ]);
const PPS_WITH_TRAILER = new Uint8Array([ ...PPS, 0x00, 0x00, 0x03 ]);
const IDR_SLICE = new Uint8Array([ 0x65, 0x88, 0x84 ]);
const P_SLICE = new Uint8Array([ 0x41, 0x9A, 0x02 ]);
const AVCC = new Uint8Array([ 1, 0x64, 0x00, 0x29, 0xFF, 0xE1, 0, SPS.byteLength, ...SPS, 1, 0, PPS.byteLength, ...PPS ]);
const FOUR_BYTE_LENGTH_SIZE = 4;
const TWO_BYTE_LENGTH_SIZE = 2;
const FRAME_MILLISECONDS = 40;

function frameWithLengths(nalUnits: readonly Uint8Array[], lengthSize: number): Uint8Array {
    return concatenate(nalUnits.flatMap((nalUnit: Uint8Array): Uint8Array[] => {
        const prefix = new Uint8Array(lengthSize);
        prefix[lengthSize - 1] = nalUnit.byteLength;
        return [ prefix, nalUnit ];
    }));
}

function frameWithStartCodes(nalUnits: readonly Uint8Array[]): Uint8Array {
    return concatenate(nalUnits.flatMap((nalUnit: Uint8Array): Uint8Array[] => [ new Uint8Array([ 0, 0, 0, 1 ]), nalUnit ]));
}

const KEY_PACKET = frameWithLengths([ SPS, PPS, IDR_SLICE ], FOUR_BYTE_LENGTH_SIZE);
const REWRITTEN_KEY_PACKET = frameWithLengths([ SPS, PPS_WITH_TRAILER, IDR_SLICE ], FOUR_BYTE_LENGTH_SIZE);
const DELTA_PACKET = frameWithLengths([ PPS, P_SLICE ], FOUR_BYTE_LENGTH_SIZE);

describe('appendH264PPSTrailers', () => {
    it.each([ TWO_BYTE_LENGTH_SIZE, FOUR_BYTE_LENGTH_SIZE ] as const)('lengthens each PPS behind %i-byte length prefixes', (lengthSize) => {
        expect(appendH264PPSTrailers(frameWithLengths([ SPS, PPS, IDR_SLICE ], lengthSize), lengthSize))
            .toEqual(frameWithLengths([ SPS, PPS_WITH_TRAILER, IDR_SLICE ], lengthSize));
    });

    it('lengthens each PPS behind Annex B start codes', () => {
        expect(appendH264PPSTrailers(frameWithStartCodes([ SPS, PPS, IDR_SLICE ]), null))
            .toEqual(frameWithStartCodes([ SPS, PPS_WITH_TRAILER, IDR_SLICE ]));
    });

    it('returns an access unit without a PPS, or with malformed framing, itself', () => {
        const withoutPPS = frameWithLengths([ IDR_SLICE ], FOUR_BYTE_LENGTH_SIZE);
        const truncated = KEY_PACKET.subarray(0, KEY_PACKET.byteLength - 1);

        expect(appendH264PPSTrailers(withoutPPS, FOUR_BYTE_LENGTH_SIZE)).toBe(withoutPPS);
        expect(appendH264PPSTrailers(truncated, FOUR_BYTE_LENGTH_SIZE)).toBe(truncated);
    });
});

describe('createH264KeyPacketPPSTrack', () => {
    it('rewrites key packets however they are read, and leaves delta packets as they are', async () => {
        const matroska = createVideoTrackMatroska({
            blocks: [ KEY_PACKET, DELTA_PACKET, KEY_PACKET, DELTA_PACKET ].map((data: Uint8Array, index: number) => ({
                data,
                keyframe: data === KEY_PACKET,
                timestampMilliseconds: index * FRAME_MILLISECONDS
            })),
            codecID: 'V_MPEG4/ISO/AVC',
            codecPrivate: AVCC,
            defaultDurationMilliseconds: FRAME_MILLISECONDS,
            pixelHeight: 1080,
            pixelWidth: 1920
        });
        const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(matroska) });
        try {
            const track = await input.getPrimaryVideoTrack();
            if (!track) {
                throw new Error('The synthetic Matroska file has no video track');
            }
            const rewrittenTrack = createH264KeyPacketPPSTrack(track, AVCC);

            const packets: EncodedPacket[] = [];
            for await (const packet of new PacketCursor(rewrittenTrack)) {
                packets.push(packet);
            }
            expect(packets.map(packet => packet.data)).toEqual([ REWRITTEN_KEY_PACKET, DELTA_PACKET, REWRITTEN_KEY_PACKET, DELTA_PACKET ]);

            const reader = new PacketReader(rewrittenTrack);
            const nextKeyPacket = await reader.getNextKey(packets[0]);
            expect(nextKeyPacket?.data).toEqual(REWRITTEN_KEY_PACKET);
            expect(nextKeyPacket?.timestamp).toBe(packets[2].timestamp);
        } finally {
            input.dispose();
        }
    });

    it('returns a track without a packet backing itself', () => {
        const track = {} as InputVideoTrack;

        expect(createH264KeyPacketPPSTrack(track, AVCC)).toBe(track);
    });
});
