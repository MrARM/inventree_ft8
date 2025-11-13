import {
  Alert,
  Badge,
  Box,
  Button,
  Card,
  Checkbox,
  Divider,
  Group,
  MantineProvider,
  NumberInput,
  Paper,
  Progress,
  Slider,
  Stack,
  Text,
  TextInput,
  Tooltip
} from '@mantine/core';
import { DataTable } from 'mantine-datatable';
import { decode, encode, type Ft8DecodeResult } from 'ft8js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

const FT8_PERIOD_MS = 15000;
const TARGET_SAMPLE_RATE = 12000;
const WATERFALL_WIDTH = 900;
const WATERFALL_HEIGHT = 360;
const DEFAULT_AUDIO_BANDWIDTH_HZ = TARGET_SAMPLE_RATE / 2;
const FREQ_LABEL_STEP_HZ = 250;
const WATERFALL_MAX_FREQ = 3000;
const WATERFALL_LINE_INTERVAL_MS = 100;
const MAX_DECODE_ROWS = 240;
const MAX_QSO_LOG = 60;

type PanelContext = {
  api?: {
    get?: (url: string) => Promise<any>;
    request?: (options: { url: string; method?: string }) => Promise<any>;
  };
  plugin?: {
    base_url?: string;
  };
  base_url?: string;
  context?: Record<string, any>;
};

type SlotInfo = {
  slotStartMs: number;
  slotEndMs: number;
  progress: number;
  remainingMs: number;
};

type DecodeMessage = {
  id: string;
  slotStartMs: number;
  utc: string;
  snr: number;
  dt: number;
  freq: number;
  text: string;
};

type SlotAudioJob = {
  slotStartMs: number;
  pcm: Float32Array;
  sampleRate: number;
};

type TxJob = {
  id: string;
  slotStartMs: number;
  message: string;
  status: 'encoding' | 'scheduled' | 'sent' | 'error';
  error?: string;
};

type QsoState = 'idle' | 'calling' | 'answering' | 'reporting' | 'rr73' | 'logged';

type QsoLogEntry = {
  id: string;
  timestamp: string;
  dxCall: string;
  dxGrid: string;
  snr: string;
  freqHz: number;
  state: QsoState;
};

const utcFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  hour12: false,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit'
});

function utcNowOffset(): number {
  return Date.now() - performance.now();
}

function slotForTime(utcMs: number): number {
  return Math.floor(utcMs / FT8_PERIOD_MS) * FT8_PERIOD_MS;
}

function nextSlotStart(clockOffsetMs: number, hysteresisMs = 750): number {
  const utcNow = performance.now() + clockOffsetMs;
  const currentSlot = slotForTime(utcNow);
  const nextSlot = currentSlot + FT8_PERIOD_MS;
  if (utcNow + hysteresisMs >= nextSlot) {
    return nextSlot + FT8_PERIOD_MS;
  }
  return nextSlot;
}

function mergeChunks(chunks: number[][]): Float32Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i += 1) {
      merged[offset + i] = chunk[i];
    }
    offset += chunk.length;
  }
  return merged;
}

function downsampleBuffer(buffer: Float32Array, inputRate: number, targetRate: number): Float32Array {
  if (!inputRate || inputRate === targetRate) {
    return buffer;
  }

  const ratio = inputRate / targetRate;
  const length = Math.floor(buffer.length / ratio);
  const result = new Float32Array(length);

  let resultIndex = 0;
  let bufferIndex = 0;

  while (resultIndex < length) {
    const nextBufferIndex = Math.floor((resultIndex + 1) * ratio);
    let accumulator = 0;
    let count = 0;
    for (let i = bufferIndex; i < nextBufferIndex && i < buffer.length; i += 1) {
      accumulator += buffer[i];
      count += 1;
    }
    result[resultIndex] = count ? accumulator / count : buffer[bufferIndex] || 0;
    resultIndex += 1;
    bufferIndex = nextBufferIndex;
  }

  return result;
}

function formatUtc(ms: number): string {
  if (!Number.isFinite(ms)) {
    return '';
  }
  return utcFormatter.format(ms);
}

function parseWords(text: string): string[] {
  return text
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

function colorScale(value: number): [number, number, number] {
  const clamped = Math.max(0, Math.min(1, value));
  if (clamped < 0.25) {
    const t = clamped / 0.25;
    return [0, Math.round(64 + t * 64), Math.round(128 + t * 127)];
  }
  if (clamped < 0.5) {
    const t = (clamped - 0.25) / 0.25;
    return [Math.round(t * 64), 128 + Math.round(t * 64), 255];
  }
  if (clamped < 0.75) {
    const t = (clamped - 0.5) / 0.25;
    return [64 + Math.round(t * 128), 192 + Math.round(t * 63), 255 - Math.round(t * 64)];
  }
  const t = (clamped - 0.75) / 0.25;
  return [192 + Math.round(t * 63), 255 - Math.round(t * 64), 191 - Math.round(t * 191)];
}

function useSlotClock(clockOffsetMs: number, onSlotChange?: (slotStartMs: number) => void): SlotInfo {
  const [slotInfo, setSlotInfo] = useState<SlotInfo>(() => {
    const utc = performance.now() + clockOffsetMs;
    const slotStart = slotForTime(utc);
    const elapsed = utc - slotStart;
    return {
      slotStartMs: slotStart,
      slotEndMs: slotStart + FT8_PERIOD_MS,
      progress: (elapsed % FT8_PERIOD_MS) / FT8_PERIOD_MS,
      remainingMs: Math.max(0, FT8_PERIOD_MS - elapsed)
    };
  });

  const prevSlotRef = useRef(slotInfo.slotStartMs);

  useEffect(() => {
    let raf: number;
    const tick = () => {
      const utc = performance.now() + clockOffsetMs;
      const slotStart = slotForTime(utc);
      const slotEnd = slotStart + FT8_PERIOD_MS;
      const elapsed = utc - slotStart;
      const progress = (elapsed % FT8_PERIOD_MS) / FT8_PERIOD_MS;
      setSlotInfo({
        slotStartMs: slotStart,
        slotEndMs: slotEnd,
        progress,
        remainingMs: Math.max(0, FT8_PERIOD_MS - elapsed)
      });
      if (slotStart !== prevSlotRef.current) {
        prevSlotRef.current = slotStart;
        onSlotChange?.(slotStart);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [clockOffsetMs, onSlotChange]);

  return slotInfo;
}

function WaterfallCanvas({
  analyser,
  onSelectFrequency
}: {
  analyser: AnalyserNode | null;
  onSelectFrequency?: (frequencyHz: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !analyser) {
      return;
    }

    canvas.width = WATERFALL_WIDTH;
    canvas.height = WATERFALL_HEIGHT;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const buffer = new Float32Array(analyser.frequencyBinCount);
    let frame = 0;
    let lastDraw = 0;

    const draw = (timestamp: number) => {
      if (!analyser) {
        return;
      }

      if (timestamp - lastDraw < WATERFALL_LINE_INTERVAL_MS) {
        frame = requestAnimationFrame(draw);
        return;
      }
      lastDraw = timestamp;

      analyser.getFloatFrequencyData(buffer);
      const usableHeight = canvas.height;
      if (usableHeight > 1) {
        const scrolled = ctx.getImageData(0, 1, canvas.width, usableHeight - 1);
        ctx.putImageData(scrolled, 0, 0);
      }
      const row = ctx.createImageData(canvas.width, 1);
      const sampleRate = analyser.context?.sampleRate ?? TARGET_SAMPLE_RATE;
      const nyquist = sampleRate / 2;
      const displayMaxFreq = Math.min(WATERFALL_MAX_FREQ, nyquist);
      for (let x = 0; x < canvas.width; x += 1) {
        const freq = (x / canvas.width) * displayMaxFreq;
        const binRatio = freq / nyquist;
        const bin = Math.min(buffer.length - 1, Math.floor(binRatio * buffer.length));
        const normalized = Math.min(1, Math.max(0, (buffer[bin] + 140) / 90));
        const [r, g, b] = colorScale(normalized);
        const offset = x * 4;
        row.data[offset] = r;
        row.data[offset + 1] = g;
        row.data[offset + 2] = b;
        row.data[offset + 3] = 255;
      }
      ctx.putImageData(row, 0, canvas.height - 1);
      frame = requestAnimationFrame(draw);
    };

    frame = requestAnimationFrame(draw);
    const handleClick = (event: MouseEvent) => {
      if (!canvas || !analyser || !event.shiftKey || !onSelectFrequency) {
        return;
      }
      const rect = canvas.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const ratio = Math.min(1, Math.max(0, x / rect.width));
      const sampleRate = analyser.context?.sampleRate ?? TARGET_SAMPLE_RATE;
      const nyquist = sampleRate / 2;
      const freq = ratio * Math.min(WATERFALL_MAX_FREQ, nyquist);
      onSelectFrequency(freq);
    };

    canvas.addEventListener('click', handleClick);

    return () => {
      cancelAnimationFrame(frame);
      canvas.removeEventListener('click', handleClick);
    };
  }, [analyser, onSelectFrequency]);

  return (
    <canvas
      ref={canvasRef}
      width={WATERFALL_WIDTH}
      height={WATERFALL_HEIGHT}
      style={{ width: '100%', height: WATERFALL_HEIGHT, backgroundColor: '#000', borderRadius: 8 }}
    />
  );
}

function FT8Panel({ context }: { context?: PanelContext }) {
  const [monitorEnabled, setMonitorEnabled] = useState(false);
  const [monitorState, setMonitorState] = useState<'idle' | 'requesting' | 'active' | 'error'>('idle');
  const [monitorError, setMonitorError] = useState<string | null>(null);
  const [clockOffsetMs, setClockOffsetMs] = useState(() => utcNowOffset());
  const [decodes, setDecodes] = useState<DecodeMessage[]>([]);
  const [selectedDecodeId, setSelectedDecodeId] = useState<string | null>(null);
  const [pendingTx, setPendingTx] = useState<TxJob[]>([]);
  const [txMessage, setTxMessage] = useState('CQ ' + (context?.context?.callsign ?? 'N0CALL') + ' ' + (context?.context?.grid ?? 'AA00'));
  const [txFrequencyHz, setTxFrequencyHz] = useState(1500);
  const [txGain, setTxGain] = useState(1);
  const [myCallSign, setMyCallSign] = useState(context?.context?.callsign ?? 'N0CALL');
  const [myGrid, setMyGrid] = useState(context?.context?.grid ?? 'AA00');
  const [dxCall, setDxCall] = useState('');
  const [dxGrid, setDxGrid] = useState('');
  const [signalReport, setSignalReport] = useState('-10');
  const [autoSeqEnabled, setAutoSeqEnabled] = useState(true);
  const [qsoState, setQsoState] = useState<QsoState>('idle');
  const [suggestedMessage, setSuggestedMessage] = useState('');
  const [qsoLog, setQsoLog] = useState<QsoLogEntry[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [statusTone, setStatusTone] = useState<'info' | 'success' | 'warning' | 'error'>('info');
  const [lastDecodeMeta, setLastDecodeMeta] = useState<{ slotStartMs: number; durationMs: number; samples: number } | null>(null);
  const [analyserNode, setAnalyserNode] = useState<AnalyserNode | null>(null);

  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const slotBufferRef = useRef<{ chunks: number[][]; sampleRate: number }>({
    chunks: [],
    sampleRate: 0
  });
  const previousSlotRef = useRef<number | null>(null);
  const decodeQueueRef = useRef<SlotAudioJob[]>([]);
  const [decodeQueueVersion, setDecodeQueueVersion] = useState(0);
  const decodingRef = useRef(false);
  const txContextRef = useRef<AudioContext | null>(null);

  const selectedDecode = useMemo(
    () => decodes.find((entry) => entry.id === selectedDecodeId) ?? null,
    [decodes, selectedDecodeId]
  );

  const slotChangeHandler = useCallback(
    (slotStartMs: number) => {
      const previousSlot = previousSlotRef.current;
      previousSlotRef.current = slotStartMs;

      if (!monitorEnabled || !previousSlot) {
        slotBufferRef.current = { chunks: [], sampleRate: slotBufferRef.current.sampleRate };
        return;
      }

      const { chunks, sampleRate } = slotBufferRef.current;

      if (!chunks.length || !sampleRate) {
        slotBufferRef.current = { chunks: [], sampleRate };
        return;
      }

      const merged = mergeChunks(chunks);
      slotBufferRef.current = { chunks: [], sampleRate };

      decodeQueueRef.current.push({
        slotStartMs: previousSlot,
        pcm: merged,
        sampleRate
      });
      setDecodeQueueVersion((value) => value + 1);
    },
    [monitorEnabled]
  );

  const slotInfo = useSlotClock(clockOffsetMs, slotChangeHandler);

  const tearDownAudioGraph = useCallback(() => {
    processorRef.current?.disconnect();
    processorRef.current = null;
    analyserRef.current?.disconnect();
    analyserRef.current = null;
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => null);
      audioCtxRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }
    slotBufferRef.current = { chunks: [], sampleRate: 0 };
    setAnalyserNode(null);
  }, []);

  useEffect(() => {
    if (!monitorEnabled) {
      tearDownAudioGraph();
      setMonitorState('idle');
      setMonitorError(null);
      return;
    }

    let cancelled = false;

    const setup = async () => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        setMonitorState('error');
        setMonitorError('Browser does not support microphone capture.');
        setMonitorEnabled(false);
        return;
      }

      try {
        setMonitorState('requesting');
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false
          }
        });
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }

        mediaStreamRef.current = stream;
        const context = new AudioContext();
        audioCtxRef.current = context;
        const source = context.createMediaStreamSource(stream);
        const analyser = context.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.8;
        analyserRef.current = analyser;
        setAnalyserNode(analyser);

        const processor = context.createScriptProcessor(4096, 1, 1);
        processorRef.current = processor;
        const sink = context.createGain();
        sink.gain.value = 0;

        source.connect(analyser);
        analyser.connect(sink);
        source.connect(processor);
        processor.connect(sink);
        sink.connect(context.destination);

        processor.onaudioprocess = (event) => {
          if (!monitorEnabled) {
            return;
          }
          const channel = event.inputBuffer.getChannelData(0);
          slotBufferRef.current.sampleRate = event.inputBuffer.sampleRate;
          slotBufferRef.current.chunks.push(Array.from(channel));
        };

        setMonitorState('active');
        setMonitorError(null);
      } catch (error: any) {
        if (cancelled) {
          return;
        }
        setMonitorState('error');
        setMonitorError(error?.message ?? 'Unable to access microphone.');
        setMonitorEnabled(false);
      }
    };

    setup();

    return () => {
      cancelled = true;
      tearDownAudioGraph();
    };
  }, [monitorEnabled, tearDownAudioGraph]);

  useEffect(() => {
    if (decodingRef.current) {
      return;
    }
    const job = decodeQueueRef.current.shift();
    if (!job) {
      return;
    }
    decodingRef.current = true;

    const run = async () => {
      try {
        const prepared =
          job.sampleRate === TARGET_SAMPLE_RATE
            ? job.pcm
            : downsampleBuffer(job.pcm, job.sampleRate, TARGET_SAMPLE_RATE);
        const start = performance.now();
        const results: Ft8DecodeResult[] = await decode(prepared);
        const durationMs = performance.now() - start;

        const messages: DecodeMessage[] = results.map((result, index) => ({
          id: `${job.slotStartMs}-${index}-${result.text}`,
          slotStartMs: job.slotStartMs,
          utc: formatUtc(job.slotStartMs),
          snr: result.db,
          dt: result.dt,
          freq: result.df,
          text: result.text.trim()
        }));

        setLastDecodeMeta({
          slotStartMs: job.slotStartMs,
          durationMs,
          samples: prepared.length
        });

        if (messages.length) {
          setDecodes((current) => {
            const merged = [...messages, ...current];
            const seen = new Set<string>();
            const unique: DecodeMessage[] = [];
            for (const item of merged) {
              if (seen.has(item.id)) {
                continue;
              }
              seen.add(item.id);
              unique.push(item);
              if (unique.length >= MAX_DECODE_ROWS) {
                break;
              }
            }
            return unique;
          });
        }
      } catch (error: any) {
        setStatusMessage(error?.message ?? 'Failed to decode FT8 audio.');
        setStatusTone('error');
      } finally {
        decodingRef.current = false;
        setDecodeQueueVersion((value) => value + 1);
      }
    };

    run();
  }, [decodeQueueVersion]);

  useEffect(() => {
    if (!autoSeqEnabled || !decodes.length || !myCallSign) {
      return;
    }
    const latest = decodes[0];
    const words = parseWords(latest.text);
    if (!words.length) {
      return;
    }

    if (words[0] === 'CQ' && words.length >= 2 && latest.text.includes('?') === false) {
      setDxCall(words[1]);
      setDxGrid(words[2] ?? '');
      setSuggestedMessage(`${words[1]} ${myCallSign} ${signalReport}`);
      setQsoState('answering');
    } else if (dxCall && latest.text.includes(myCallSign) && latest.text.includes(dxCall)) {
      if (qsoState === 'answering') {
        setSuggestedMessage(`${dxCall} ${myCallSign} R${signalReport}`);
        setQsoState('reporting');
      } else if (qsoState === 'reporting' && latest.text.includes('RR73')) {
        setSuggestedMessage(`${dxCall} ${myCallSign} 73`);
        setQsoState('rr73');
      }
    }
  }, [autoSeqEnabled, decodes, dxCall, myCallSign, qsoState, signalReport]);

  const ensureTxContext = useCallback(async () => {
    if (!txContextRef.current || txContextRef.current.state === 'closed') {
      txContextRef.current = new AudioContext({
        sampleRate: TARGET_SAMPLE_RATE,
        latencyHint: 'playback'
      });
    }
    if (txContextRef.current.state === 'suspended') {
      await txContextRef.current.resume();
    }
    return txContextRef.current;
  }, []);

  const scheduleTransmission = useCallback(
    async (message: string) => {
      if (!message.trim()) {
        setStatusMessage('TX message is empty.');
        setStatusTone('warning');
        return;
      }
      const slotStartMs = nextSlotStart(clockOffsetMs);
      const jobId = `${slotStartMs}-${message}-${Math.random().toString(16).slice(2)}`;
      setPendingTx((current) => [
        { id: jobId, slotStartMs, message, status: 'encoding' },
        ...current
      ]);

      try {
        const waveform = await encode(message, txFrequencyHz);
        if (!waveform) {
          throw new Error('Encoder rejected message.');
        }
        const txCtx = await ensureTxContext();
        const buffer = txCtx.createBuffer(1, waveform.length, TARGET_SAMPLE_RATE);
        const normalizedWave = new Float32Array(waveform);
        buffer.copyToChannel(normalizedWave, 0, 0);
        const source = txCtx.createBufferSource();
        source.buffer = buffer;
        const gainNode = txCtx.createGain();
        gainNode.gain.value = txGain;
        source.connect(gainNode).connect(txCtx.destination);

        const utcNow = performance.now() + clockOffsetMs;
        const delaySeconds = Math.max(0, slotStartMs - utcNow) / 1000;
        source.start(txCtx.currentTime + delaySeconds);

        setPendingTx((current) =>
          current.map((job) =>
            job.id === jobId ? { ...job, status: 'scheduled', slotStartMs } : job
          )
        );

        source.onended = () => {
          setPendingTx((current) =>
            current.map((job) => (job.id === jobId ? { ...job, status: 'sent' } : job))
          );
        };
      } catch (error: any) {
        setPendingTx((current) =>
          current.map((job) =>
            job.id === jobId
              ? { ...job, status: 'error', error: error?.message ?? 'Encode failed' }
              : job
          )
        );
        setStatusMessage(error?.message ?? 'Failed to schedule transmission.');
        setStatusTone('error');
      }
    },
    [clockOffsetMs, ensureTxContext, txFrequencyHz, txGain]
  );

  const handleAdoptSuggested = useCallback(() => {
    if (!suggestedMessage) {
      return;
    }
    setTxMessage(suggestedMessage);
  }, [suggestedMessage]);

  const handleUseSelectedDecode = useCallback(() => {
    if (!selectedDecode) {
      return;
    }
    const words = parseWords(selectedDecode.text);
    if (!words.length) {
      return;
    }

    if (words[0] === 'CQ' && words.length >= 2) {
      setDxCall(words[1]);
      setDxGrid(words[2] ?? '');
      setTxMessage(`${words[1]} ${myCallSign} ${signalReport}`);
    } else {
      setDxCall(words[0]);
      setTxMessage(`${words[0]} ${myCallSign} ${signalReport}`);
    }
  }, [selectedDecode, myCallSign, signalReport]);

  const handleLogQso = useCallback(() => {
    if (!dxCall) {
      setStatusMessage('No DX callsign selected for logging.');
      setStatusTone('warning');
      return;
    }
    const entry: QsoLogEntry = {
      id: `${dxCall}-${Date.now()}`,
      timestamp: formatUtc(performance.now() + clockOffsetMs),
      dxCall,
      dxGrid,
      snr: signalReport,
      freqHz: txFrequencyHz,
      state: qsoState
    };
    setQsoLog((current) => [entry, ...current].slice(0, MAX_QSO_LOG));
    setQsoState('logged');
  }, [clockOffsetMs, dxCall, dxGrid, qsoState, signalReport, txFrequencyHz]);

  const handleResetQso = useCallback(() => {
    setDxCall('');
    setDxGrid('');
    setSuggestedMessage('');
    setQsoState('idle');
  }, []);

  const monitorBadgeColor =
    monitorState === 'active' ? 'green' : monitorState === 'error' ? 'red' : 'gray';
  const slotElapsedSeconds = slotInfo.progress * (FT8_PERIOD_MS / 1000);
  const slotRemainingSeconds = Math.max(0, slotInfo.remainingMs) / 1000;
  const audioBandwidthHz =
    analyserNode?.context?.sampleRate && analyserNode.context.sampleRate > 0
      ? analyserNode.context.sampleRate / 2
      : DEFAULT_AUDIO_BANDWIDTH_HZ;
  const displayBandwidthHz = Math.min(audioBandwidthHz, WATERFALL_MAX_FREQ);
  const freqMarkers = useMemo(() => {
    const markers: number[] = [];
    const maxMarker = Math.floor(displayBandwidthHz / FREQ_LABEL_STEP_HZ) * FREQ_LABEL_STEP_HZ;
    for (let freq = 0; freq <= maxMarker; freq += FREQ_LABEL_STEP_HZ) {
      markers.push(freq);
    }
    return markers;
  }, [displayBandwidthHz]);

  const handleWaterfallSelect = useCallback(
    (frequencyHz: number) => {
      const clamped = Math.max(50, Math.min(frequencyHz, displayBandwidthHz));
      setTxFrequencyHz(Number(clamped.toFixed(1)));
      setStatusMessage(`TX audio offset tuned to ${clamped.toFixed(1)} Hz`);
      setStatusTone('info');
    },
    [displayBandwidthHz]
  );

  const decodeColumns = useMemo(
    () => [
      { accessor: 'utc', title: 'UTC', width: 160 },
      {
        accessor: 'freq',
        title: 'Freq (Hz)',
        width: 120,
        render: (record: DecodeMessage) => Math.round(record.freq)
      },
      {
        accessor: 'snr',
        title: 'SNR',
        width: 90,
        render: (record: DecodeMessage) => `${record.snr} dB`
      },
      {
        accessor: 'dt',
        title: 'ΔT',
        width: 90,
        render: (record: DecodeMessage) => record.dt.toFixed(2)
      },
      {
        accessor: 'text',
        title: 'Message',
        render: (record: DecodeMessage) => record.text
      }
    ],
    []
  );

  const txColumns = useMemo(
    () => [
      {
        accessor: 'slotStartMs',
        title: 'Slot',
        render: (record: TxJob) => formatUtc(record.slotStartMs)
      },
      { accessor: 'message', title: 'Message' },
      {
        accessor: 'status',
        title: 'Status',
        width: 140,
        render: (record: TxJob) =>
          record.status === 'error'
            ? `${record.status}${record.error ? `: ${record.error}` : ''}`
            : record.status
      }
    ],
    []
  );

  const qsoColumns = useMemo(
    () => [
      { accessor: 'timestamp', title: 'UTC', width: 160 },
      { accessor: 'dxCall', title: 'DX Call', width: 120 },
      { accessor: 'dxGrid', title: 'Grid', width: 90 },
      { accessor: 'snr', title: 'Rpt', width: 80 },
      {
        accessor: 'freqHz',
        title: 'Freq (Hz)',
        width: 120,
        render: (record: QsoLogEntry) => Math.round(record.freqHz)
      },
      { accessor: 'state', title: 'State', width: 120 }
    ],
    []
  );

  return (
    <Paper withBorder p="md" radius="md" mih="100vh">
      <Stack gap="md">
        <Group justify="space-between" align="center">
          <Group gap="xs">
            <Badge color={monitorBadgeColor}>
              {monitorEnabled ? `Monitor ${monitorState}` : 'Monitor disabled'}
            </Badge>
            <Text size="sm">
              Slot {formatUtc(slotInfo.slotStartMs)} · next {formatUtc(slotInfo.slotEndMs)}
            </Text>
          </Group>
          <Group gap="xs">
            <Box>
              <Text size="xs" c="dimmed">
                Elapsed
              </Text>
              <Text fw={600}>{slotElapsedSeconds.toFixed(1)} s</Text>
            </Box>
            <Box>
              <Text size="xs" c="dimmed">
                Next decode window
              </Text>
              <Text fw={600}>{slotRemainingSeconds.toFixed(1)} s</Text>
            </Box>
            <Tooltip label="Resync browser clock to system time">
              <Button
                variant="light"
                size="xs"
                onClick={() => setClockOffsetMs(utcNowOffset())}
              >
                Resync Clock
              </Button>
            </Tooltip>
            <Button onClick={() => setMonitorEnabled((value) => !value)}>
              {monitorEnabled ? 'Stop Monitor' : 'Start Monitor & Decode'}
            </Button>
          </Group>
        </Group>
        <Progress value={slotInfo.progress * 100} />

        {statusMessage ? (
          <Alert
            color={
              statusTone === 'success'
                ? 'green'
                : statusTone === 'error'
                  ? 'red'
                  : statusTone === 'warning'
                    ? 'yellow'
                    : 'blue'
            }
            withCloseButton
            onClose={() => setStatusMessage(null)}
          >
            {statusMessage}
          </Alert>
        ) : null}

        {monitorError ? (
          <Alert color="red" variant="light">
            {monitorError}
          </Alert>
        ) : null}

        <Group align="flex-start" gap="lg" wrap="wrap">
          <Stack gap="md" style={{ flex: '2 1 640px' }}>
            <Card withBorder padding="md" radius="md">
              <Stack gap="xs">
                <Group justify="space-between">
                  <Text fw={600}>Waterfall Monitor</Text>
                  <Text size="xs" c="dimmed">
                    Hold shift and click to pick an audio offset
                  </Text>
                </Group>
                <Box style={{ position: 'relative' }}>
                  <WaterfallCanvas analyser={analyserNode} onSelectFrequency={handleWaterfallSelect} />
                  <Box
                    style={{
                      position: 'absolute',
                      bottom: 6,
                      left: 0,
                      right: 0,
                      pointerEvents: 'none',
                      fontSize: 10,
                      color: '#fff'
                    }}
                  >
                    {freqMarkers.map((freq) => (
                      <Box
                        component="span"
                        key={freq}
                        style={{
                          position: 'absolute',
                          left: `${(freq / displayBandwidthHz) * 100}%`,
                          transform: 'translate(-50%, 0)',
                          backgroundColor: 'rgba(0, 0, 0, 0.7)',
                          padding: '0 4px',
                          borderRadius: 4,
                          whiteSpace: 'nowrap',
                          lineHeight: 1.2
                        }}
                      >
                        {freq}
                      </Box>
                    ))}
                  </Box>
                </Box>
              </Stack>
            </Card>

            <Card withBorder padding="md" radius="md">
              <Stack gap="xs">
                <Group justify="space-between">
                  <Text fw={600}>Live Decodes</Text>
                  <Text size="sm" c="dimmed">
                    {monitorEnabled ? 'Decoding every 15 s slot' : 'Monitor disabled'}
                  </Text>
                </Group>
                <DataTable
                  records={decodes}
                  columns={decodeColumns}
                  striped
                  highlightOnHover
                  withTableBorder
                  withColumnBorders
                  pinFirstColumn
                  height={320}
                  idAccessor="id"
                  selectedRecords={selectedDecode ? [selectedDecode] : []}
                  onRowClick={({ record }) => setSelectedDecodeId(record.id)}
                  noRecordsText={
                    monitorEnabled
                      ? 'Waiting for first FT8 decode…'
                      : 'Enable monitor to begin decoding.'
                  }
                />
                {lastDecodeMeta ? (
                  <Text size="xs" c="dimmed">
                    Last decode {formatUtc(lastDecodeMeta.slotStartMs)} · {lastDecodeMeta.samples} samples ·{' '}
                    {lastDecodeMeta.durationMs.toFixed(0)} ms decode time
                  </Text>
                ) : null}
              </Stack>
            </Card>

            <Card withBorder padding="md" radius="md">
              <Stack gap="xs">
                <Group justify="space-between">
                  <Text fw={600}>QSO Log</Text>
                  <Text size="sm" c="dimmed">
                    Recent {qsoLog.length} frames
                  </Text>
                </Group>
                <DataTable
                  records={qsoLog}
                  columns={qsoColumns}
                  withTableBorder
                  withColumnBorders
                  striped
                  highlightOnHover
                  height={200}
                  idAccessor="id"
                  noRecordsText="No logged QSOs yet."
                />
              </Stack>
            </Card>
          </Stack>

          <Stack gap="md" style={{ flex: '1 1 360px' }}>
            <Card withBorder padding="md" radius="md" shadow="xs">
              <Stack gap="md">
                <Text fw={600}>Operator Controls</Text>
                <Group align="flex-end" wrap="wrap" gap="xs">
                  <TextInput
                    label="My callsign"
                    value={myCallSign}
                    onChange={(event) => setMyCallSign(event.currentTarget.value.toUpperCase())}
                    style={{ width: 180 }}
                  />
                  <TextInput
                    label="My grid"
                    value={myGrid}
                    onChange={(event) => setMyGrid(event.currentTarget.value.toUpperCase())}
                    style={{ width: 140 }}
                  />
                  <TextInput
                    label="DX callsign"
                    value={dxCall}
                    onChange={(event) => setDxCall(event.currentTarget.value.toUpperCase())}
                    style={{ width: 180 }}
                  />
                  <TextInput
                    label="DX grid"
                    value={dxGrid}
                    onChange={(event) => setDxGrid(event.currentTarget.value.toUpperCase())}
                    style={{ width: 140 }}
                  />
                  <NumberInput
                    label="Audio offset (Hz)"
                    value={txFrequencyHz}
                    min={50}
                    max={Math.round(displayBandwidthHz)}
                    step={1}
                    onChange={(value) => setTxFrequencyHz(Number(value) || 0)}
                    style={{ width: 200 }}
                  />
                  <NumberInput
                    label="Signal report"
                    value={signalReport}
                    onChange={(value) => setSignalReport(String(value ?? '0'))}
                    style={{ width: 160 }}
                  />
                  <Checkbox
                    label="Auto sequence"
                    checked={autoSeqEnabled}
                    onChange={(event) => setAutoSeqEnabled(event.currentTarget.checked)}
                  />
                </Group>

                <Divider />

                <Group align="flex-end" gap="xs">
                  <TextInput
                    label="Next transmit message"
                    value={txMessage}
                    onChange={(event) => setTxMessage(event.currentTarget.value.toUpperCase())}
                    style={{ flex: 1 }}
                  />
                  <Button variant="light" onClick={handleAdoptSuggested} disabled={!suggestedMessage}>
                    Use Suggested
                  </Button>
                  <Button onClick={() => scheduleTransmission(txMessage)}>Send Next Slot</Button>
                </Group>
                <Stack gap="xs">
                  <Box>
                    <Text size="sm" fw={500}>
                      TX Gain
                    </Text>
                    <Slider
                      min={0.05}
                      max={2}
                      step={0.05}
                      value={txGain}
                      onChange={setTxGain}
                      label={(value) => `${Math.round(value * 100)}%`}
                    />
                  </Box>
                  <Group gap="md">
                    <Box style={{ flex: 1 }}>
                      <Text size="sm" c="dimmed">
                        Suggested message
                      </Text>
                      <Text fw={500}>{suggestedMessage || '—'}</Text>
                    </Box>
                    <Box style={{ flex: 1 }}>
                      <Text size="sm" c="dimmed">
                        QSO state
                      </Text>
                      <Text fw={500}>{qsoState}</Text>
                    </Box>
                  </Group>
                </Stack>
                <Group gap="xs">
                  <Button variant="light" onClick={handleUseSelectedDecode} disabled={!selectedDecode}>
                    Pull from decode
                  </Button>
                  <Button variant="outline" color="green" onClick={handleLogQso}>
                    Log QSO
                  </Button>
                  <Button variant="subtle" color="red" onClick={handleResetQso}>
                    Reset
                  </Button>
                </Group>
              </Stack>
            </Card>

            <Card withBorder padding="md" radius="md">
              <Stack gap="xs">
                <Text fw={600}>Transmit Queue</Text>
                <DataTable
                  records={pendingTx}
                  columns={txColumns}
                  withTableBorder
                  withColumnBorders
                  striped
                  highlightOnHover
                  height={200}
                  idAccessor="id"
                  noRecordsText="No queued transmissions."
                />
              </Stack>
            </Card>
          </Stack>
        </Group>
      </Stack>
    </Paper>
  );
}

export function renderFT8Panel(target: HTMLElement, context?: PanelContext) {
  createRoot(target).render(
    <MantineProvider>
      <FT8Panel context={context} />
    </MantineProvider>
  );
}
