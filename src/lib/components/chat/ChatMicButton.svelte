<script lang="ts" module>
    export type ChatMicButtonProps = {
        disabled?: boolean;
        onTranscript: (text: string) => void;
        maxDurationSec?: number;
    };
</script>

<script lang="ts">
    import { Button } from "$lib/components/ui/button";
    import { appState } from "$lib/state.svelte.js";
    import { voiceState, type TranscribeArgs } from "$lib/voice.svelte.js";
    import { openarc } from "$lib/client.svelte.js";
    import { formatTime, filenameFromPath } from "$lib/audio";
    import { Mic, Square, Loader2 } from "@lucide/svelte";

    type SttKind = "whisper" | "qwen3_asr";
    type RawModel = { model_name?: string; model_type?: string } & Record<
        string,
        unknown
    >;

    let {
        disabled = false,
        onTranscript,
        maxDurationSec = 300,
    }: ChatMicButtonProps = $props();

    const sttModel = $derived.by<{ name: string; kind: SttKind } | null>(() => {
        const raw = (openarc.status?.models ?? []) as RawModel[];
        const found = raw.find(
            (m) =>
                m?.model_type === "whisper" || m?.model_type === "qwen3_asr",
        );
        if (!found?.model_name) return null;
        return {
            name: String(found.model_name),
            kind: found.model_type as SttKind,
        };
    });

    let isRecording = $state(false);
    let isBusy = $state(false);
    let elapsedSec = $state(0);

    let mediaRecorder: MediaRecorder | null = null;
    let mediaStream: MediaStream | null = null;
    let chunks: Blob[] = [];
    let recordedMime = "audio/webm;codecs=opus";
    let timerId: ReturnType<typeof setInterval> | null = null;
    let startedAt = 0;

    const noModel = $derived(sttModel === null);
    const inactive = $derived(disabled || noModel);

    function clearTimer() {
        if (timerId !== null) {
            clearInterval(timerId);
            timerId = null;
        }
    }

    function tearDownStream() {
        if (mediaStream) {
            for (const track of mediaStream.getTracks()) {
                try {
                    track.stop();
                } catch {
                    // best-effort cleanup
                }
            }
            mediaStream = null;
        }
        mediaRecorder = null;
        chunks = [];
    }

    function pickMimeType(): string {
        const candidates = [
            "audio/webm;codecs=opus",
            "audio/webm",
            "audio/ogg;codecs=opus",
            "audio/ogg",
            "audio/mp4",
        ];
        if (typeof MediaRecorder === "undefined") return candidates[0];
        for (const m of candidates) {
            try {
                if (MediaRecorder.isTypeSupported(m)) return m;
            } catch {
                // ignore
            }
        }
        return candidates[0];
    }

    async function start() {
        if (isRecording || isBusy || inactive) return;
        try {
            if (!navigator.mediaDevices?.getUserMedia) {
                throw new Error("getUserMedia is not available in this webview");
            }
            mediaStream = await navigator.mediaDevices.getUserMedia({
                audio: true,
            });
            recordedMime = pickMimeType();
            const recorder = new MediaRecorder(mediaStream, {
                mimeType: recordedMime,
            });
            mediaRecorder = recorder;
            chunks = [];
            recorder.ondataavailable = (ev) => {
                if (ev.data && ev.data.size > 0) chunks.push(ev.data);
            };
            recorder.onstop = () => void finalize();
            recorder.start(1000);
            isRecording = true;
            startedAt = Date.now();
            elapsedSec = 0;
            clearTimer();
            timerId = setInterval(() => {
                elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
                if (elapsedSec >= maxDurationSec) void stop();
            }, 250);
            appState.addLog("v2", "Chat mic recording started");
        } catch (e) {
            appState.addLog(
                "error",
                "Failed to start chat recording",
                e instanceof Error ? e.message : String(e),
            );
            tearDownStream();
            isRecording = false;
            clearTimer();
        }
    }

    async function stop() {
        if (!isRecording) return;
        const recorder = mediaRecorder;
        isRecording = false;
        clearTimer();
        if (recorder && recorder.state !== "inactive") {
            try {
                recorder.stop();
            } catch (e) {
                appState.addLog("warn", "Chat recorder stop failed", String(e));
            }
        }
    }

    async function finalize() {
        isBusy = true;
        try {
            const collected = chunks.slice();
            const mime = recordedMime;
            tearDownStream();
            if (collected.length === 0) {
                appState.addLog("warn", "Chat recording produced no audio");
                return;
            }
            const blob = new Blob(collected, { type: mime });
            const bytes = new Uint8Array(await blob.arrayBuffer());
            const saved = await voiceState.saveRecording(bytes, mime);
            if (!saved) {
                appState.addLog("error", "Saving chat recording returned null");
                return;
            }
            const model = sttModel;
            if (!model) {
                appState.addLog("warn", "No STT model loaded for transcription");
                return;
            }
            const adv = voiceState.advanced.qwen3Asr;
            const args: TranscribeArgs = {
                audioPath: saved.path,
                model: model.name,
                responseFormat: adv.responseFormat,
                openarcAsr:
                    model.kind === "qwen3_asr"
                        ? {
                              language:
                                  adv.language === "auto"
                                      ? undefined
                                      : adv.language,
                              max_tokens: adv.maxTokens,
                              max_chunk_sec: adv.maxChunkSec,
                              search_expand_sec: adv.searchExpandSec,
                              min_window_ms: adv.minWindowMs,
                          }
                        : undefined,
                sourceLabel: filenameFromPath(saved.path),
            };
            const res = await voiceState.transcribe(args);
            const text = res?.body.text?.trim();
            if (text) onTranscript(text);
            else appState.addLog("warn", "Transcription returned empty text");
        } catch (e) {
            appState.addLog(
                "error",
                "Failed to finalize chat recording",
                e instanceof Error ? e.message : String(e),
            );
        } finally {
            isBusy = false;
            elapsedSec = 0;
        }
    }

    function toggle() {
        if (isRecording) void stop();
        else void start();
    }

    const title = $derived(
        noModel
            ? "Load a Whisper or Qwen3-ASR model to dictate"
            : isRecording
              ? "Stop recording"
              : "Record a message",
    );

    $effect(() => {
        return () => {
            clearTimer();
            if (mediaRecorder && mediaRecorder.state !== "inactive") {
                try {
                    mediaRecorder.stop();
                } catch {
                    // ignore
                }
            }
            tearDownStream();
        };
    });
</script>

<div class="flex items-center gap-1.5">
    <Button
        variant="ghost"
        size="icon"
        class={isRecording
            ? "h-8 w-8 text-destructive"
            : "h-8 w-8 text-muted-foreground"}
        disabled={inactive || isBusy}
        onclick={toggle}
        {title}
        aria-label={title}
    >
        {#if isBusy}
            <Loader2 class="w-4 h-4 animate-spin" />
        {:else if isRecording}
            <Square class="w-4 h-4 fill-current" />
        {:else}
            <Mic class="w-4 h-4" />
        {/if}
    </Button>
    {#if isRecording}
        <span class="font-mono text-xs text-destructive tabular-nums">
            {formatTime(elapsedSec)}
        </span>
    {/if}
</div>
