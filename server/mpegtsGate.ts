import type { Writable } from 'node:stream';

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
// 2^33 / 90000 Hz = exact 33-bit MPEG-TS PTS wrap interval (~26.512 hours)
const TS_PTS_WRAP_SEC = 8589934592 / 90000;
const MAX_PUBLISHER_BACKPRESSURE_BYTES = 16 * 1024 * 1024;

export interface ActiveSinkCallbacks {
  writable: Writable;
  onAttachedKeyframe?: (info: { keyframePtsSec: number; unwrappedTimelineSec: number }) => void;
  onBackpressureStall?: (bufferedBytes: number) => void;
}

export interface GateStats {
  unwrappedElapsedSec: number;
  wrapOffsetSec: number;
  lastVideoPtsSec: number | null;
  lastKeyframePtsSec: number | null;
  discontinuities: number;
  keyframesSeen: number;
  sinkAttached: boolean;
  sinkWaitingForKeyframe: boolean;
}

function parsePesPtsSec(pkt: Buffer): { streamId: number; ptsSec: number } | null {
  const pusi = (pkt[1] & 0x40) !== 0;
  if (!pusi) return null;

  const afc = (pkt[3] >> 4) & 0x3;
  if (afc !== 1 && afc !== 3) return null;

  const payloadOffset = afc === 3 ? 5 + pkt[4] : 4;
  if (payloadOffset + 14 > TS_PACKET_SIZE) return null;

  // Check PES start code prefix 0x00 0x00 0x01
  if (pkt[payloadOffset] !== 0x00 || pkt[payloadOffset + 1] !== 0x00 || pkt[payloadOffset + 2] !== 0x01) {
    return null;
  }

  const streamId = pkt[payloadOffset + 3];
  const isVideoPes = streamId >= 0xe0 && streamId <= 0xef;
  const isAudioPes = streamId >= 0xc0 && streamId <= 0xdf;
  if (!isVideoPes && !isAudioPes) return null;

  const ptsDtsFlags = (pkt[payloadOffset + 7] >> 6) & 0x3;
  if (ptsDtsFlags !== 2 && ptsDtsFlags !== 3) return null;

  const b0 = pkt[payloadOffset + 9];
  const b1 = pkt[payloadOffset + 10];
  const b2 = pkt[payloadOffset + 11];
  const b3 = pkt[payloadOffset + 12];
  const b4 = pkt[payloadOffset + 13];

  const pts90k =
    (b0 & 0x0e) * 536870912 +
    (b1 & 0xff) * 4194304 +
    (b2 & 0xfe) * 16384 +
    (b3 & 0xff) * 128 +
    ((b4 & 0xfe) >> 1);

  return {
    streamId,
    ptsSec: pts90k / 90000,
  };
}

function parsePmtPidFromPat(pkt: Buffer): number | null {
  const pusi = (pkt[1] & 0x40) !== 0;
  const afc = (pkt[3] >> 4) & 0x3;
  if (!pusi || (afc !== 1 && afc !== 3)) return null;

  const payloadOffset = afc === 3 ? 5 + pkt[4] : 4;
  if (payloadOffset + 12 > TS_PACKET_SIZE) return null;

  const pointerField = pkt[payloadOffset];
  const sectionStart = payloadOffset + 1 + pointerField;
  if (sectionStart + 12 > TS_PACKET_SIZE) return null;
  if (pkt[sectionStart] !== 0x00) return null; // table_id 0x00 = PAT

  const sectionLength = ((pkt[sectionStart + 1] & 0x0f) << 8) | pkt[sectionStart + 2];
  const entriesStart = sectionStart + 8;
  const entriesEnd = Math.min(TS_PACKET_SIZE - 4, sectionStart + 3 + sectionLength - 4);

  for (let off = entriesStart; off + 4 <= entriesEnd; off += 4) {
    const programNumber = (pkt[off] << 8) | pkt[off + 1];
    const pid = ((pkt[off + 2] & 0x1f) << 8) | pkt[off + 3];
    if (programNumber !== 0 && pid !== 0) {
      return pid;
    }
  }
  return null;
}

/**
 * Live 188-byte MPEG-TS parser & zero-replay keyframe gate.
 *
 * Producer (Stage 1) pushes continuous MPEG-TS packets into `pushChunk()`.
 * Output Publisher (Stage 2) attaches via `attachSink()` and NEVER receives
 * pre-disconnect frames: it cleanly snaps to the very next live PAT+PMT+IDR
 * keyframe so viewers experience continuous progression with zero replayed video.
 */
export class MpegTsKeyframeGate {
  private remainder: Buffer = Buffer.alloc(0);
  private patPacket: Buffer | null = null;
  private pmtPacket: Buffer | null = null;
  private pmtPid = 0x1000;
  private videoPid: number | null = null;
  private audioPid: number | null = null;

  private initialVideoPtsSec: number | null = null;
  private lastRawVideoPtsSec: number | null = null;
  private wrapCount = 0;
  private unwrappedElapsedSec = 0;
  private lastKeyframePtsSec: number | null = null;
  private discontinuities = 0;
  private keyframesSeen = 0;

  private sink: ActiveSinkCallbacks | null = null;
  private waitingForKeyframe = false;
  private attachedKeyframeRawPtsSec: number | null = null;
  private sinkAudioGateCleared = false;
  private stallNotified = false;
  private pendingWriteChunks: Buffer[] = [];

  private onDiscontinuity?: (msg: string) => void;

  constructor(options?: { onDiscontinuity?: (msg: string) => void }) {
    this.onDiscontinuity = options?.onDiscontinuity;
  }

  public resetForNewProducer(): void {
    this.remainder = Buffer.alloc(0);
    this.patPacket = null;
    this.pmtPacket = null;
    this.videoPid = null;
    this.audioPid = null;
    this.initialVideoPtsSec = null;
    this.lastRawVideoPtsSec = null;
    this.wrapCount = 0;
    this.unwrappedElapsedSec = 0;
    this.lastKeyframePtsSec = null;
    this.stallNotified = false;
    this.pendingWriteChunks = [];
    if (this.sink) {
      this.waitingForKeyframe = true;
      this.attachedKeyframeRawPtsSec = null;
      this.sinkAudioGateCleared = false;
    }
  }

  public attachSink(callbacks: ActiveSinkCallbacks): void {
    this.sink = callbacks;
    this.waitingForKeyframe = true;
    this.attachedKeyframeRawPtsSec = null;
    this.sinkAudioGateCleared = false;
    this.stallNotified = false;
    this.pendingWriteChunks = [];
  }

  public detachSink(): void {
    this.sink = null;
    this.waitingForKeyframe = false;
    this.attachedKeyframeRawPtsSec = null;
    this.sinkAudioGateCleared = false;
    this.stallNotified = false;
    this.pendingWriteChunks = [];
  }

  public getStats(): GateStats {
    return {
      unwrappedElapsedSec: this.unwrappedElapsedSec,
      wrapOffsetSec: this.wrapCount * TS_PTS_WRAP_SEC,
      lastVideoPtsSec: this.lastRawVideoPtsSec,
      lastKeyframePtsSec: this.lastKeyframePtsSec,
      discontinuities: this.discontinuities,
      keyframesSeen: this.keyframesSeen,
      sinkAttached: Boolean(this.sink),
      sinkWaitingForKeyframe: this.waitingForKeyframe,
    };
  }

  public pushChunk(chunk: Buffer): void {
    if (!chunk || chunk.length === 0) return;

    const combined = this.remainder.length > 0 ? Buffer.concat([this.remainder, chunk]) : chunk;
    let offset = 0;
    let runStart = -1;
    let runEnd = -1;

    const flushContiguousRun = () => {
      if (runStart !== -1 && runEnd > runStart) {
        this.pendingWriteChunks.push(combined.subarray(runStart, runEnd));
      }
      runStart = -1;
      runEnd = -1;
    };

    // Resync onto 0x47 MPEG-TS packet boundaries if ever unaligned
    while (offset + TS_PACKET_SIZE <= combined.length) {
      if (combined[offset] !== TS_SYNC_BYTE) {
        flushContiguousRun();
        const nextSync = combined.indexOf(TS_SYNC_BYTE, offset + 1);
        if (nextSync === -1) {
          offset = combined.length;
          break;
        }
        offset = nextSync;
        continue;
      }

      const pkt = combined.subarray(offset, offset + TS_PACKET_SIZE);
      const outcome = this.processPacket(pkt);

      if (outcome === 'inject_keyframe') {
        flushContiguousRun();
        if (this.patPacket && this.pmtPacket) {
          this.pendingWriteChunks.push(
            this.patPacket,
            this.pmtPacket,
            Buffer.from(pkt),
          );
        }
      } else if (outcome === 'forward') {
        if (runStart === -1) {
          runStart = offset;
        }
        runEnd = offset + TS_PACKET_SIZE;
      } else {
        flushContiguousRun();
      }

      offset += TS_PACKET_SIZE;
    }

    flushContiguousRun();

    if (offset < combined.length) {
      this.remainder = Buffer.from(combined.subarray(offset));
    } else {
      this.remainder = Buffer.alloc(0);
    }

    this.flushPendingToSink();
  }

  private processPacket(pkt: Buffer): 'drop' | 'forward' | 'inject_keyframe' {
    const pid = ((pkt[1] & 0x1f) << 8) | pkt[2];
    const afc = (pkt[3] >> 4) & 0x3;
    const rai =
      (afc === 2 || afc === 3) && pkt[4] > 0 ? (pkt[5] & 0x40) !== 0 : false;

    if (pid === 0x0000) {
      this.patPacket = Buffer.from(pkt);
      const parsedPmt = parsePmtPidFromPat(pkt);
      if (parsedPmt !== null) {
        this.pmtPid = parsedPmt;
      }
      return this.sink && !this.waitingForKeyframe ? 'forward' : 'drop';
    }

    if (pid === this.pmtPid) {
      this.pmtPacket = Buffer.from(pkt);
      return this.sink && !this.waitingForKeyframe ? 'forward' : 'drop';
    }

    const pes = parsePesPtsSec(pkt);
    if (pes) {
      if (pes.streamId >= 0xe0 && pes.streamId <= 0xef) {
        this.videoPid = pid;
        this.updateVideoPts(pes.ptsSec);
      } else if (pes.streamId >= 0xc0 && pes.streamId <= 0xdf) {
        this.audioPid = pid;
      }
    }

    const isVideoKeyStart =
      rai &&
      ((this.videoPid !== null && pid === this.videoPid) ||
        (pes !== null && pes.streamId >= 0xe0 && pes.streamId <= 0xef));

    if (isVideoKeyStart) {
      this.keyframesSeen += 1;
      if (pes) {
        this.lastKeyframePtsSec = pes.ptsSec;
      }

      if (this.sink && this.waitingForKeyframe && this.patPacket && this.pmtPacket) {
        // Attach publisher cleanly on this fresh live IDR boundary: PAT + PMT + Video Keyframe
        this.waitingForKeyframe = false;
        this.attachedKeyframeRawPtsSec = pes?.ptsSec ?? this.lastRawVideoPtsSec;
        this.sinkAudioGateCleared = false;
        this.sink.onAttachedKeyframe?.({
          keyframePtsSec: this.attachedKeyframeRawPtsSec ?? 0,
          unwrappedTimelineSec: this.unwrappedElapsedSec,
        });
        return 'inject_keyframe';
      }
    }

    if (!this.sink || this.waitingForKeyframe) {
      return 'drop';
    }

    // Drop any stray pre-keyframe audio packets from before our attached IDR timestamp
    if (
      !this.sinkAudioGateCleared &&
      pes &&
      this.audioPid !== null &&
      pid === this.audioPid &&
      this.attachedKeyframeRawPtsSec !== null
    ) {
      let diff = pes.ptsSec - this.attachedKeyframeRawPtsSec;
      if (diff < -TS_PTS_WRAP_SEC / 2) diff += TS_PTS_WRAP_SEC;
      if (diff < -0.04) {
        return 'drop';
      }
      this.sinkAudioGateCleared = true;
    }

    return 'forward';
  }

  private updateVideoPts(ptsSec: number): void {
    if (this.initialVideoPtsSec === null) {
      this.initialVideoPtsSec = ptsSec;
      this.lastRawVideoPtsSec = ptsSec;
      this.unwrappedElapsedSec = 0;
      return;
    }

    const prev = this.lastRawVideoPtsSec ?? ptsSec;
    const delta = ptsSec - prev;

    if (delta < -TS_PTS_WRAP_SEC / 2) {
      // Normal 33-bit MPEG-TS PCR/PTS rollover (~26.5 hours)
      this.wrapCount += 1;
    } else if (delta < -0.5) {
      // Unexpected backward PTS jump inside producer stream
      this.discontinuities += 1;
      this.onDiscontinuity?.(
        `Detected producer PTS discontinuity (${prev.toFixed(2)}s -> ${ptsSec.toFixed(2)}s).`,
      );
    }

    this.lastRawVideoPtsSec = ptsSec;
    const total = this.wrapCount * TS_PTS_WRAP_SEC + ptsSec - this.initialVideoPtsSec;
    if (total > this.unwrappedElapsedSec) {
      this.unwrappedElapsedSec = total;
    }
  }

  private flushPendingToSink(): void {
    if (this.pendingWriteChunks.length === 0) return;
    if (!this.sink) {
      this.pendingWriteChunks = [];
      return;
    }

    const writable = this.sink.writable;
    if (writable.destroyed || !writable.writable) {
      this.pendingWriteChunks = [];
      return;
    }

    const batch =
      this.pendingWriteChunks.length === 1
        ? this.pendingWriteChunks[0]
        : Buffer.concat(this.pendingWriteChunks);
    this.pendingWriteChunks = [];

    if (writable.writableLength > MAX_PUBLISHER_BACKPRESSURE_BYTES) {
      if (!this.stallNotified) {
        this.stallNotified = true;
        this.sink.onBackpressureStall?.(writable.writableLength);
      }
      return;
    }

    try {
      writable.write(batch);
    } catch {
      // Pipe write errors are handled by child close/error events on publisher
    }
  }
}
