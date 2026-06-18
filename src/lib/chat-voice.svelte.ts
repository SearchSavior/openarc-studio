import { invoke } from "@tauri-apps/api/core";
import { appState } from "$lib/state.svelte.js";
import { openarc } from "$lib/client.svelte.js";
import {
    voiceState,
    isVoiceCloneCapable,
    type SpeechArgs,
} from "$lib/voice.svelte.js";
import { KOKORO_VOICES } from "$lib/kokoro";
import { QWEN3_TTS_SPEAKERS } from "$lib/qwen3_tts_speakers";
import { base64ToBytes } from "$lib/audio";

type TtsKind =
    | "kokoro"
    | "qwen3_tts_custom_voice"
    | "qwen3_tts_voice_clone";

type RawModel = { model_name?: string; model_type?: string } & Record<
    string,
    unknown
>;

type TtsModelEntry = {
    name: string;
    kind: TtsKind;
};

export type ChatVoiceOption = {
    id: string;
    label: string;
    group: string;
    modelName: string;
    kind: TtsKind;
    source: "profile" | "kokoro" | "qwen3_speaker";
    kokoroVoiceId?: string;
    kokoroLangCode?: string;
    qwen3SpeakerId?: string;
    profileId?: string;
};

export type ChatVoiceGroup = {
    label: string;
    options: ChatVoiceOption[];
};

const VOICE_KEY = "chat_tts_voice";
const AUTOPLAY_KEY = "chat_tts_autoplay";

class ChatVoice {
    selectedVoiceId = $state<string | null>(null);
    autoPlay = $state(false);
    synthMsgKey = $state<string | null>(null);
    playingMsgKey = $state<string | null>(null);

    private audio: HTMLAudioElement | null = null;
    private currentUrl: string | null = null;
    private playSeq = 0;

    ttsModels = $derived.by<TtsModelEntry[]>(() => {
        const raw = (openarc.status?.models ?? []) as RawModel[];
        return raw
            .filter(
                (m) =>
                    m?.model_type === "kokoro" ||
                    m?.model_type === "qwen3_tts_custom_voice" ||
                    m?.model_type === "qwen3_tts_voice_clone",
            )
            .map((m) => ({
                name: String(m.model_name ?? ""),
                kind: m.model_type as TtsKind,
            }))
            .filter((m) => m.name.length > 0);
    });

    cloneCapableModelName = $derived.by<string | null>(() => {
        const preferred = this.ttsModels.find(
            (m) => m.kind === "qwen3_tts_voice_clone",
        );
        if (preferred) return preferred.name;
        const fallback = this.ttsModels.find((m) =>
            isVoiceCloneCapable(m.kind, m.name),
        );
        return fallback?.name ?? null;
    });

    voiceOptions = $derived.by<ChatVoiceOption[]>(() => {
        const opts: ChatVoiceOption[] = [];
        const cloneModel = this.cloneCapableModelName;
        if (cloneModel) {
            for (const p of voiceState.profiles) {
                if (!p.refAudioPath) continue;
                opts.push({
                    id: `profile:${p.id}`,
                    label: p.label,
                    group: "Saved voices",
                    modelName: cloneModel,
                    kind: "qwen3_tts_voice_clone",
                    source: "profile",
                    profileId: p.id,
                });
            }
        }
        for (const m of this.ttsModels) {
            if (m.kind === "kokoro") {
                for (const v of KOKORO_VOICES) {
                    opts.push({
                        id: `kokoro:${m.name}:${v.id}`,
                        label: v.label,
                        group: m.name,
                        modelName: m.name,
                        kind: "kokoro",
                        source: "kokoro",
                        kokoroVoiceId: v.id,
                        kokoroLangCode: v.langCode,
                    });
                }
            } else if (m.kind === "qwen3_tts_custom_voice") {
                for (const s of QWEN3_TTS_SPEAKERS) {
                    opts.push({
                        id: `qwen3:${m.name}:${s.id}`,
                        label: s.label,
                        group: m.name,
                        modelName: m.name,
                        kind: m.kind,
                        source: "qwen3_speaker",
                        qwen3SpeakerId: s.id,
                    });
                }
            }
        }
        return opts;
    });

    voiceGroups = $derived.by<ChatVoiceGroup[]>(() => {
        const groups: ChatVoiceGroup[] = [];
        const byLabel = new Map<string, ChatVoiceGroup>();
        for (const opt of this.voiceOptions) {
            let g = byLabel.get(opt.group);
            if (!g) {
                g = { label: opt.group, options: [] };
                byLabel.set(opt.group, g);
                groups.push(g);
            }
            g.options.push(opt);
        }
        return groups;
    });

    available = $derived(this.voiceOptions.length > 0);

    selectedOption = $derived.by<ChatVoiceOption | null>(() => {
        const opts = this.voiceOptions;
        if (opts.length === 0) return null;
        const match = opts.find((o) => o.id === this.selectedVoiceId);
        return match ?? opts[0];
    });

    loadPrefs() {
        if (typeof localStorage === "undefined") return;
        const v = localStorage.getItem(VOICE_KEY);
        if (v) this.selectedVoiceId = v;
        this.autoPlay = localStorage.getItem(AUTOPLAY_KEY) === "true";
    }

    setVoice(id: string | null) {
        this.selectedVoiceId = id;
        if (typeof localStorage !== "undefined") {
            if (id) localStorage.setItem(VOICE_KEY, id);
            else localStorage.removeItem(VOICE_KEY);
        }
    }

    setAutoPlay(on: boolean) {
        this.autoPlay = on;
        if (typeof localStorage !== "undefined") {
            localStorage.setItem(AUTOPLAY_KEY, on ? "true" : "false");
        }
    }

    private buildArgs(option: ChatVoiceOption, text: string): SpeechArgs | null {
        const adv = voiceState.advanced.qwen3Tts;
        if (option.source === "profile") {
            const profile = voiceState.profiles.find(
                (p) => p.id === option.profileId,
            );
            if (!profile) return null;
            return {
                model: option.modelName,
                input: text,
                voice: profile.label,
                voiceProfileId: profile.id,
                responseFormat: "wav",
                openarcTts: {
                    qwen3_tts: {
                        input: text,
                        instruct: null,
                        language: null,
                        temperature: adv.temperature,
                        top_k: adv.topK,
                        top_p: adv.topP,
                        repetition_penalty: adv.repetitionPenalty,
                        max_new_tokens: adv.maxNewTokens,
                        do_sample: adv.doSample,
                        stream: false,
                    },
                },
            };
        }
        if (option.source === "kokoro") {
            const voiceId = option.kokoroVoiceId ?? "";
            const langCode = option.kokoroLangCode ?? "a";
            return {
                model: option.modelName,
                input: text,
                voice: voiceId,
                language: langCode,
                responseFormat: "wav",
                openarcTts: {
                    kokoro: {
                        input: text,
                        voice: voiceId,
                        lang_code: langCode,
                        speed: 1.0,
                        character_count_chunk:
                            voiceState.advanced.kokoro.characterCountChunk,
                        response_format: "wav",
                    },
                },
            };
        }
        const speakerId = option.qwen3SpeakerId ?? "";
        return {
            model: option.modelName,
            input: text,
            voice: speakerId,
            responseFormat: "wav",
            openarcTts: {
                qwen3_tts: {
                    input: text,
                    speaker: speakerId,
                    instruct: null,
                    language: null,
                    temperature: adv.temperature,
                    top_k: adv.topK,
                    top_p: adv.topP,
                    repetition_penalty: adv.repetitionPenalty,
                    max_new_tokens: adv.maxNewTokens,
                    do_sample: adv.doSample,
                    stream: false,
                },
            },
        };
    }

    private async synthesize(text: string): Promise<string | null> {
        const option = this.selectedOption;
        if (!option) return null;
        const args = this.buildArgs(option, text);
        if (!args) return null;
        appState.addLog(
            "v1",
            "Chat TTS synthesis starting",
            `model=${args.model} voice=${args.voice ?? ""}`,
        );
        try {
            const res = await invoke<{ path: string }>("audio_speech", {
                req: {
                    model: args.model,
                    input: args.input,
                    voice: args.voice,
                    instructions: args.instructions,
                    language: args.language,
                    responseFormat: args.responseFormat,
                    openarcTts: args.openarcTts,
                    voiceProfileId: args.voiceProfileId,
                },
            });
            return res.path;
        } catch (e) {
            appState.addLog("error", "Chat TTS synthesis failed", String(e));
            return null;
        }
    }

    async play(text: string, msgKey: string) {
        const trimmed = text.trim();
        if (!trimmed) return;
        if (!this.selectedOption) {
            appState.addLog("warn", "No TTS voice selected for chat playback");
            return;
        }
        this.stop();
        const token = this.playSeq;
        this.synthMsgKey = msgKey;
        let path: string | null = null;
        try {
            path = await this.synthesize(trimmed);
        } finally {
            if (token === this.playSeq) this.synthMsgKey = null;
        }
        if (!path || token !== this.playSeq) return;
        try {
            const b64 = await invoke<string>("read_audio_file", { path });
            if (token !== this.playSeq) return;
            const blob = new Blob([base64ToBytes(b64)], { type: "audio/wav" });
            const url = URL.createObjectURL(blob);
            const audio = new Audio(url);
            this.audio = audio;
            this.currentUrl = url;
            this.playingMsgKey = msgKey;
            audio.onended = () => this.cleanupPlayback();
            audio.onerror = () => {
                appState.addLog("error", "Chat TTS playback failed", path ?? "");
                this.cleanupPlayback();
            };
            await audio.play();
        } catch (e) {
            appState.addLog("error", "Failed to play chat TTS audio", String(e));
            this.cleanupPlayback();
        }
    }

    stop() {
        this.playSeq++;
        this.synthMsgKey = null;
        if (this.audio) {
            try {
                this.audio.pause();
            } catch {
                // ignore
            }
        }
        this.cleanupPlayback();
    }

    private cleanupPlayback() {
        if (this.currentUrl) {
            URL.revokeObjectURL(this.currentUrl);
            this.currentUrl = null;
        }
        this.audio = null;
        this.playingMsgKey = null;
    }
}

export const chatVoice = new ChatVoice();
