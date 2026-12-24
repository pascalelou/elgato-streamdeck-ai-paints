import { isRepeatedPrompt, normalizeRandomPrompt, randomInputSignature, rememberPrompt, RANDOM_MAX_ATTEMPTS } from "../services/random-prompt";
import streamDeck, {
  action,
  type DialUpEvent,
  type DidReceiveSettingsEvent,
  type KeyUpEvent,
  type SendToPluginEvent,
  SingletonAction,
  type TouchTapEvent,
  type WillAppearEvent
} from "@elgato/streamdeck";
import type { JsonValue } from "@elgato/utils";

import { CloudflareImageService, type GenerateImageOptions } from "../services/cloudflare-ai";
import { CloudflareTextPromptService, type GeneratePromptOptions, type GeneratedPromptResult } from "../services/cloudflare-text";
import { normalizeActionSettings, normalizeGlobalSettings, toCredentials } from "../settings/normalize";
import type { ActionSettings, Credentials, GenerationState, GenerationUpdate, GlobalSettings } from "../settings/types";
import { AppError, toAppError } from "../utils/errors";
import { createLogger, type Logger } from "../utils/logging";

export const ACTION_UUID = "com.f00d4tehg0dz.aipaints.action";
export const SETTINGS_TIMEOUT_MS = 10_000;
export const GENERATION_TIMEOUT_MS = 120_000;

type ImageService = { generateImage(options: GenerateImageOptions): Promise<string> };
type TextPromptService = { generatePrompt(options: GeneratePromptOptions): Promise<GeneratedPromptResult> };
type ActionHandle = WillAppearEvent<ActionSettings>["action"];

type GenerateActionOptions = {
  imageService?: ImageService;
  textPromptService?: TextPromptService;
  getGlobalSettings?: () => Promise<GlobalSettings>;
  sendToPropertyInspector?: (actionId: string, update: GenerationUpdate) => Promise<void>;
  settingsTimeoutMs?: number;
  generationTimeoutMs?: number;
  logger?: Logger;
  randomSeed?: () => number;
};

type GenerateMessage = { type?: unknown; positivePrompt?: unknown; negativePrompt?: unknown; mode?: unknown; randomCategory?: unknown; randomCreativity?: unknown };

type ResolvedGeneration = { finalPrompt: string; imageSeed: number | null; promptSeed: number | null };

@action({ UUID: ACTION_UUID })
export class GenerateAction extends SingletonAction<ActionSettings> {
  private readonly imageService: ImageService;
  private readonly textPromptService: TextPromptService;
  private readonly getGlobalSettings: () => Promise<GlobalSettings>;
  private readonly sendToPropertyInspector: (actionId: string, update: GenerationUpdate) => Promise<void>;
  private readonly settingsTimeoutMs: number;
  private readonly generationTimeoutMs: number;
  private readonly logger: Logger;
  private readonly createRandomSeed: () => number;
  private readonly states = new Map<string, GenerationState>();
  private readonly settingsByContext = new Map<string, ActionSettings>();

  constructor(options: GenerateActionOptions = {}) {
    super();
    this.imageService = options.imageService ?? new CloudflareImageService();
    this.textPromptService = options.textPromptService ?? new CloudflareTextPromptService();
    this.getGlobalSettings = options.getGlobalSettings ?? (() => streamDeck.settings.getGlobalSettings<GlobalSettings>());
    this.sendToPropertyInspector = options.sendToPropertyInspector ?? (async (actionId, update) => {
      if (streamDeck.ui.action?.id === actionId) await streamDeck.ui.sendToPropertyInspector(update);
    });
    this.settingsTimeoutMs = options.settingsTimeoutMs ?? SETTINGS_TIMEOUT_MS;
    this.generationTimeoutMs = options.generationTimeoutMs ?? GENERATION_TIMEOUT_MS;
    this.logger = options.logger ?? createLogger("GenerateAction");
    this.createRandomSeed = options.randomSeed ?? randomSeed;
  }

  override async onWillAppear(ev: WillAppearEvent<ActionSettings>): Promise<void> {
    await this.restore(ev.action, ev.payload.settings);
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<ActionSettings>): Promise<void> {
    await this.restore(ev.action, ev.payload.settings);
  }

  override async onKeyUp(ev: KeyUpEvent<ActionSettings>): Promise<void> {
    await this.generateForAction(ev.action, ev.payload.settings);
  }

  override async onDialUp(ev: DialUpEvent<ActionSettings>): Promise<void> {
    await this.generateForAction(ev.action, ev.payload.settings);
  }

  override async onTouchTap(ev: TouchTapEvent<ActionSettings>): Promise<void> {
    await this.generateForAction(ev.action, ev.payload.settings);
  }

  override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, ActionSettings>): Promise<void> {
    const payload = ev.payload && typeof ev.payload === "object" ? (ev.payload as GenerateMessage) : {};
    if (payload.type !== "generate" && payload.type !== "rerollPrompt") return;
    if (this.getState(ev.action.id) === "generating") return;
    const current = normalizeActionSettings(ev.action.getSettings ? await ev.action.getSettings() : {});
    const incoming = normalizeActionSettings({
      ...current,
      ...(Object.hasOwn(payload, "positivePrompt") ? { positivePrompt: payload.positivePrompt } : {}),
      ...(Object.hasOwn(payload, "negativePrompt") ? { negativePrompt: payload.negativePrompt } : {}),
      ...(Object.hasOwn(payload, "mode") ? { mode: payload.mode } : {}),
      ...(Object.hasOwn(payload, "randomCategory") ? { randomCategory: payload.randomCategory } : {}),
      ...(Object.hasOwn(payload, "randomCreativity") ? { randomCreativity: payload.randomCreativity } : {})
    });
    await ev.action.setSettings(incoming);
    await this.generateForAction(ev.action, incoming, payload.type === "rerollPrompt");
  }

  getState(actionId: string): GenerationState {
    return this.states.get(actionId) ?? "idle";
  }

  async generateForAction(actionHandle: ActionHandle, rawSettings?: unknown, promptOnly = false): Promise<string | null> {
    const actionId = actionHandle.id;
    if (this.getState(actionId) === "generating") {
      this.logger.debug("Duplicate generation ignored", { actionId });
      return null;
    }

    const settings = normalizeActionSettings(rawSettings ?? this.settingsByContext.get(actionId));
    if (promptOnly && settings.mode !== "random-ai") return null;
    this.settingsByContext.set(actionId, settings);
    this.states.set(actionId, "generating");
    await this.notify(actionId, "generating", settings.mode === "random-ai" ? "Generating random prompt..." : "Generating image...");
    this.logger.info("Generation started", { actionId, mode: settings.mode });

    const generationController = new AbortController();
    const timeout = setTimeout(() => generationController.abort(), this.generationTimeoutMs);
    try {
      const globalSettings = normalizeGlobalSettings(
        await withTimeout(this.getGlobalSettings(), this.settingsTimeoutMs, "SETTINGS_TIMEOUT")
      );
      const credentials = toCredentials(globalSettings);
      const resolved = await this.resolveGeneration(settings, credentials, generationController.signal, promptOnly);
      if (generationController.signal.aborted) throw new AppError("GENERATION_TIMEOUT", "Generation timed out.");
      if (promptOnly) {
        const updated = {
          ...settings,
          randomHistory: rememberPrompt(settings.randomHistory, resolved.finalPrompt),
          randomDraft: { prompt: resolved.finalPrompt, seed: resolved.promptSeed, signature: randomInputSignature(settings) }
        };
        await actionHandle.setSettings(updated);
        this.settingsByContext.set(actionId, updated);
        this.states.set(actionId, "success");
        await this.notify(actionId, "success", "Prompt ready. Reroll or Generate the image.", null, undefined, updated);
        return resolved.finalPrompt;
      }
      this.logger.info("Image request started", { actionId, mode: settings.mode, seeded: resolved.imageSeed !== null });
      const image = await this.imageService.generateImage({
        prompt: resolved.finalPrompt,
        negativePrompt: settings.negativePrompt,
        credentials,
        signal: generationController.signal,
        ...(resolved.imageSeed === null ? {} : { seed: resolved.imageSeed })
      });
      if (generationController.signal.aborted) {
        throw new AppError("GENERATION_TIMEOUT", "Cloudflare image generation timed out.");
      }

      const updated = {
        ...settings,
        randomHistory: settings.mode === "random-ai" ? rememberPrompt(settings.randomHistory, resolved.finalPrompt) : settings.randomHistory,
        randomDraft: null,
        lastImage: image,
        lastResolvedPrompt: resolved.finalPrompt,
        lastPromptSeed: resolved.promptSeed,
        lastImageSeed: resolved.imageSeed
      };
      this.settingsByContext.set(actionId, updated);
      if (actionHandle.isKey()) await actionHandle.setImage(image);
      await actionHandle.setSettings(updated);
      this.states.set(actionId, "success");
      await this.notify(actionId, "success", "Image generated successfully.", image, undefined, updated);
      if (actionHandle.isKey()) await actionHandle.showOk();
      this.logger.info("Stream Deck image updated", { actionId });
      return image;
    } catch (error) {
      const normalized = generationController.signal.aborted
        ? new AppError("GENERATION_TIMEOUT", "Cloudflare image generation timed out.")
        : toAppError(error);
      this.states.set(actionId, "error");
      this.logger.error("Generation failed", normalized);
      await this.notify(actionId, "error", normalized.userMessage, null, normalized);
      if (actionHandle.isKey()) await actionHandle.showAlert();
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async resolveGeneration(settings: ActionSettings, credentials: Credentials, signal: AbortSignal, promptOnly = false): Promise<ResolvedGeneration> {
    this.logger.debug("Mode resolved", { mode: settings.mode });
    if (settings.mode === "prompt") return { finalPrompt: settings.positivePrompt, imageSeed: null, promptSeed: null };
    if (settings.mode === "variation") {
      return { finalPrompt: settings.positivePrompt, imageSeed: this.createRandomSeed(), promptSeed: null };
    }

    if (!promptOnly && settings.randomDraft?.signature === randomInputSignature(settings)) {
      return { finalPrompt: settings.randomDraft.prompt, promptSeed: settings.randomDraft.seed, imageSeed: this.createRandomSeed() };
    }
    let history = settings.randomHistory;
    for (let attempt = 0; attempt < RANDOM_MAX_ATTEMPTS; attempt += 1) {
      if (signal.aborted) throw new AppError("GENERATION_TIMEOUT", "Generation timed out.");
      const promptSeed = this.createRandomSeed();
      let generated: GeneratedPromptResult;
      try {
        generated = await this.textPromptService.generatePrompt({
          category: settings.randomCategory,
          creativity: settings.randomCreativity,
          recentPrompts: history,
          userPrompt: settings.positivePrompt,
          negativePrompt: settings.negativePrompt,
          credentials, signal, seed: promptSeed
        });
      } catch (error) {
        if (error instanceof AppError && error.code === "TEXT_INVALID_RESPONSE") continue;
        throw error;
      }
      const prompt = normalizeRandomPrompt(generated.prompt);
      if (!prompt) continue;
      if (isRepeatedPrompt(prompt, history)) {
        history = rememberPrompt(history, prompt);
        continue;
      }
      return { finalPrompt: prompt, promptSeed: generated.seed, imageSeed: promptOnly ? null : this.createRandomSeed() };
    }
    throw new AppError("RANDOM_PROMPT_EXHAUSTED", "Unable to create a valid, distinct prompt after three attempts. Please reroll or adjust the creative direction.");
  }

  private async restore(actionHandle: ActionHandle, rawSettings: unknown): Promise<void> {
    const settings = normalizeActionSettings(rawSettings);
    this.settingsByContext.set(actionHandle.id, settings);
    if (this.getState(actionHandle.id) === "generating") return;
    this.states.set(actionHandle.id, "idle");
    if (settings.lastImage && actionHandle.isKey()) await actionHandle.setImage(settings.lastImage);
  }

  private async notify(
    actionId: string,
    state: GenerationState,
    status: string,
    image: string | null = null,
    error?: AppError,
    settings?: ActionSettings
  ): Promise<void> {
    await this.sendToPropertyInspector(actionId, {
      type: "generationUpdate",
      state,
      status,
      image,
      ...(settings ? { settings } : {}),
      details: error ? { code: error.code, httpStatus: error.status, message: error.userMessage } : null
    });
  }
}

export function randomSeed(): number {
  const values = new Uint32Array(1);
  crypto.getRandomValues(values);
  return ((values[0] ?? 0) % 0x7fffffff) + 1;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, code: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new AppError(code, "Unable to read Stream Deck settings.")), timeoutMs);
      })
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
