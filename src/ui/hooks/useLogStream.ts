// Long-running log stream hook. Wraps the `aws/logs.ts` follow() async
// generator and pushes new lines into a bounded ring buffer kept in
// component state.
//
// Why a ring buffer (and not infinite array): an active production
// service can emit tens of thousands of lines per minute. Rendering
// them all in Ink kills the terminal — so we cap at 1000 lines and
// rely on the LLM root-cause analysis (which picks the most interesting
// lines) for the bigger picture.

import {useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction} from 'react';

import {follow, tailAcrossStreams, tailLastLines} from '../../aws/logs.js';
import type {LogLine} from '../../types.js';

const MAX_LINES = 1000;
// Number of historical lines to seed the panel with before live-tailing.
const SEED_LINES = 50;

export interface LogStreamState {
    lines: LogLine[];
    /** True once the first poll cycle has completed (connected, even if idle). */
    started: boolean;
    error: string | null;
}

interface StreamSinks {
    setLines: Dispatch<SetStateAction<LogLine[]>>;
    setStarted: Dispatch<SetStateAction<boolean>>;
    setError: Dispatch<SetStateAction<string | null>>;
    buffer: MutableRefObject<LogLine[]>;
    cancelled: () => boolean;
}

export function useLogStream(region: string, logGroup: string | null): LogStreamState {

    const [lines, setLines] = useState<LogLine[]>([]);
    const [started, setStarted] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const bufferRef = useRef<LogLine[]>([]);
    const flushTimer = useRef<NodeJS.Timeout | null>(null);

    useEffect(() => {

        if (!logGroup) return;
        const ctrl = new AbortController();

        // Batch flushes so we don't trigger a React render per log line —
        // a noisy app can produce 100s/sec and Ink will choke if we re-render
        // each time. 250ms gives the feel of "live" without the cost.
        flushTimer.current = setInterval(() => flushBuffer(bufferRef, setLines), 250);

        let cancelled = false;
        const sinks: StreamSinks = {setLines, setStarted, setError, buffer: bufferRef, cancelled: () => cancelled};

        (async () => {

            const cursor = await seedLines(region, logGroup, sinks);

            if (cursor !== null) await followInto(region, logGroup, cursor, ctrl.signal, sinks);

        })();

        return () => {

            cancelled = true;
            ctrl.abort();
            if (flushTimer.current) clearInterval(flushTimer.current);
            flushTimer.current = null;
            bufferRef.current = [];

        };

    }, [region, logGroup]);

    return {lines, started, error};

}

function capLines(lines: LogLine[]): LogLine[] {

    return lines.length > MAX_LINES ? lines.slice(lines.length - MAX_LINES) : lines;

}

function flushBuffer(buffer: MutableRefObject<LogLine[]>, setLines: Dispatch<SetStateAction<LogLine[]>>): void {

    if (buffer.current.length === 0) return;
    const next = buffer.current;

    buffer.current = [];
    setLines((prev) => capLines(prev.concat(next)));

}

/**
 * Seed with the most recent SEED_LINES lines (regardless of age), so the
 * live tail can start from the newest seeded line with no gap and no
 * duplicate refetch. Returns that cursor, or null once the stream is cancelled.
 */
async function seedLines(region: string, logGroup: string, sinks: StreamSinks): Promise<number | null> {

    let cursor = Date.now();

    try {

        // Seed across *all* task streams so every running / just-stopped
        // task shows on first paint — not just whichever task is
        // chattiest. Fall back to the most-recent lines (any age) for a
        // quiet service with nothing in the recent window.
        let seed = await tailAcrossStreams(region, logGroup, {
            sinceMs: Date.now() - (30 * 60_000),
            perStream: SEED_LINES,
        });

        if (seed.length === 0) seed = await tailLastLines(region, logGroup, SEED_LINES);

        if (sinks.cancelled()) return null;
        if (seed.length > 0) {

            sinks.setLines(capLines(seed));
            cursor = seed[seed.length - 1]!.timestamp.getTime() + 1;

        }
        sinks.setStarted(true);

    } catch (err) {

        if (!sinks.cancelled()) {

            sinks.setError(err instanceof Error ? err.message : String(err));
            sinks.setStarted(true);

        }

    }

    return cursor;

}

async function followInto(
    region: string,
    logGroup: string,
    cursor: number,
    signal: AbortSignal,
    sinks: StreamSinks,
): Promise<void> {

    try {

        // onPoll flips `started` after the first completed poll cycle —
        // so idle log groups still show as connected rather than a
        // permanent "connecting…". setStarted(true) is idempotent.
        const stream = follow(region, logGroup, {
            signal,
            intervalMs: 2500,
            sinceMs: cursor,
            onPoll: () => sinks.setStarted(true),
        });

        for await (const line of stream) {

            sinks.buffer.current.push(line);

        }

    } catch (err) {

        if (!sinks.cancelled()) sinks.setError(err instanceof Error ? err.message : String(err));

    } finally {

        if (!sinks.cancelled()) sinks.setStarted(true);

    }

}
