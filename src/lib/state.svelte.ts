import { untrack } from "svelte";
import { invoke } from "@tauri-apps/api/core";

export type AppSettings = {
  runtimeMode: "local" | "remote";
  remoteEndpoint: string;
  apiKey: string;
  startOnBoot: boolean;
  autoUpdate: boolean;
  compactMode: boolean;
  autoScroll: boolean;
  showVramEstimator: boolean;
  defaultModelPath: string;
  curatedManifestUrl: string;
};

function migrateLegacySettings(s: AppSettings, defaults: AppSettings): boolean {
  let changed = false;
  const url = s.curatedManifestUrl?.trim();
  if (!url || !/^https?:\/\//i.test(url)) {
    s.curatedManifestUrl = defaults.curatedManifestUrl;
    changed = true;
  }
  return changed;
}

export type LogLevel = "error" | "warn" | "info" | "v1" | "v2" | "v3" | "v4";

export type LogEntry = {
  id: string;
  timestamp: Date;
  level: LogLevel;
  message: string;
  details?: string;
};

export const appState = $state({
  settingsOpen: false,
  downloaderOpen: false,
  leftPanelOpen: true,
  rightPanelOpen: true,
  hasCompletedSetup: false,

  linkConfirmOpen: false,
  linkConfirmUrl: "",
  linkConfirmResolve: null as ((value: boolean) => void) | null,

  activeLlmModel: null as string | null,
  activeSttModel: null as string | null,
  activeTtsModel: null as string | null,

  logs: [] as LogEntry[],

  addLog(level: LogLevel, message: string, details?: string) {
    untrack(() => {
      this.logs.unshift({
        id: Date.now().toString() + Math.random().toString(36).substring(2, 9),
        timestamp: new Date(),
        level,
        message,
        details,
      });
      if (this.logs.length > 2000) {
        this.logs.pop();
      }
    });
  },

  clearLogs() {
    this.logs = [];
  },

  confirmLink(url: string): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.linkConfirmResolve) {
        this.linkConfirmResolve(false);
      }
      this.linkConfirmUrl = url;
      this.linkConfirmResolve = resolve;
      this.linkConfirmOpen = true;
    });
  },

  settings: {
    runtimeMode: "remote" as "local" | "remote",
    remoteEndpoint: "http://127.0.0.1:8000",
    apiKey: "openarc-api-key",
    startOnBoot: false,
    autoUpdate: true,
    compactMode: false,
    autoScroll: true,
    showVramEstimator: false,
    defaultModelPath: "~/.cache/openarc/models",
    curatedManifestUrl:
      "https://raw.githubusercontent.com/SearchSavior/openarc-studio/main/curated_manifest_repo.json",
  } as AppSettings,

  async saveSettings() {
    if (typeof window !== "undefined") {
      try {
        await invoke("save_settings", {
          settings: this.settings,
          hasCompletedSetup: this.hasCompletedSetup,
        });
      } catch (e) {
        console.error("Failed to save settings to disk", e);
        localStorage.setItem("openarc_settings", JSON.stringify(this.settings));
        localStorage.setItem(
          "hasCompletedSetup",
          this.hasCompletedSetup ? "true" : "false",
        );
      }
    }
  },

  async loadSettings() {
    if (typeof window !== "undefined") {
      const defaults = { ...this.settings };
      let migrated = false;

      try {
        const data = await invoke<any>("load_app_settings");
        if (data && data.settings) {
          this.settings = { ...this.settings, ...data.settings };
          this.hasCompletedSetup = data.hasCompletedSetup === true;
          migrated = migrateLegacySettings(this.settings, defaults);
          if (migrated) await this.saveSettings();
          return;
        }
      } catch (e) {
        console.error("Failed to load settings from disk", e);
      }

      const saved = localStorage.getItem("openarc_settings");
      if (saved) {
        try {
          const parsed = JSON.parse(saved);
          this.settings = { ...this.settings, ...parsed };
        } catch (e) {
          console.error("Failed to parse settings", e);
        }
      }
      this.hasCompletedSetup =
        localStorage.getItem("hasCompletedSetup") === "true";
      migrated = migrateLegacySettings(this.settings, defaults);
      if (migrated) await this.saveSettings();
    }
  },
});
