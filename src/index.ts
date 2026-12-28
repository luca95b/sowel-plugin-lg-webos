/**
 * Sowel plugin: LG webOS TVs over the local network, each with its own connection.
 * Publishes the media player model of Sowel's spec 256.
 */

import { readPairings, readTvs, writePairings, type TvConfig } from "./config.js";
import { openSocket, type OpenSocket } from "./ssap.js";
import { Tv, type DataPoint, type OrderPoint } from "./tv.js";
import { sendWake } from "./wake.js";

interface Logger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
  debug(obj: object, msg: string): void;
}

interface PluginDeps {
  logger: Logger;
  eventBus: { emit(event: { type: string; integrationId?: string }): void };
  settingsManager: { get(key: string): string | undefined; set(key: string, value: string): void };
  deviceManager: {
    upsertFromDiscovery(
      integrationId: string,
      source: string,
      device: { friendlyName: string; manufacturer?: string; model?: string; data: DataPoint[]; orders: OrderPoint[] },
    ): void;
    updateDeviceData(integrationId: string, sourceDeviceId: string, payload: Record<string, unknown>): void;
    updateDeviceStatus(integrationId: string, sourceDeviceId: string, status: "online" | "offline"): void;
    getAll(): { integrationId: string; sourceDeviceId: string }[];
  };
  pluginDir: string;
}

type IntegrationStatus = "connected" | "disconnected" | "not_configured" | "error";

interface IntegrationSettingDef {
  key: string;
  label: string;
  type: "text" | "password" | "number" | "boolean";
  required: boolean;
  defaultValue?: string;
}

const INTEGRATION_ID = "lg_webos";
const PREFIX = `integration.${INTEGRATION_ID}.`;

/** Mirrored in manifest.json. Sowel's audit log hides a value only when its key says "token" or "secret". */
const SETTINGS: IntegrationSettingDef[] = [
  { key: "tvs", label: "TVs", type: "text", required: true },
  { key: "pairing_tokens", label: "Pairing keys", type: "password", required: false },
];

class LgWebosPlugin {
  readonly id = INTEGRATION_ID;
  readonly name = "LG webOS TV";
  readonly description = "LG webOS TVs over the local network";
  readonly icon = "Tv";

  private tvs: Tv[] = [];
  private status: IntegrationStatus = "disconnected";
  private configProblem: string | null = null;

  constructor(
    private readonly deps: PluginDeps,
    private readonly open: OpenSocket = openSocket,
    private readonly wake: typeof sendWake = sendWake,
  ) {}

  getStatus(): IntegrationStatus {
    return this.isConfigured() ? this.status : "not_configured";
  }

  getStatusDetail(): string | null {
    const problems = this.tvs.filter((tv) => tv.problem).map((tv) => `${tv.name}: ${tv.problem}`);
    return this.configProblem ?? (problems.join(". ") || null);
  }

  isConfigured(): boolean {
    return Boolean(this.get("tvs")?.trim());
  }

  getSettingsSchema(): IntegrationSettingDef[] {
    return SETTINGS;
  }

  async start(): Promise<void> {
    if (this.tvs.length > 0) await this.stop();
    if (!this.isConfigured()) return;
    let configs: TvConfig[];
    try {
      configs = readTvs(this.get("tvs") ?? "");
      this.configProblem = null;
    } catch (err) {
      this.configProblem = err instanceof Error ? err.message : String(err);
      this.setStatus("error");
      return;
    }
    // A TV taken off the list keeps its device: a typing mistake must not undo the user's equipments.
    for (const { integrationId, sourceDeviceId } of this.deps.deviceManager.getAll()) {
      if (integrationId !== INTEGRATION_ID || configs.some((c) => c.name === sourceDeviceId)) continue;
      this.deps.deviceManager.updateDeviceStatus(INTEGRATION_ID, sourceDeviceId, "offline");
    }
    this.tvs = configs.map((config) => this.createTv(config));
    this.updateStatus();
    for (const tv of this.tvs) tv.start();
    this.deps.logger.info({ tvs: this.tvs.length }, "LG webOS plugin started");
  }

  async stop(): Promise<void> {
    for (const tv of this.tvs) tv.stop();
    this.tvs = [];
    this.configProblem = null;
    this.setStatus("disconnected");
    this.deps.logger.info({}, "LG webOS plugin stopped");
  }

  async refresh(): Promise<void> {
    for (const tv of this.tvs) tv.retry();
  }

  async executeOrder(device: { sourceDeviceId: string }, orderKey: string, value: unknown): Promise<void> {
    const tv = this.tvs.find((t) => t.name === device.sourceDeviceId);
    if (!tv) throw new Error(`${device.sourceDeviceId} is not in the list of TVs`);
    await tv.execute(orderKey, value);
  }

  private createTv({ name, host }: TvConfig): Tv {
    const { deviceManager, logger, settingsManager } = this.deps;
    return new Tv({
      name,
      host,
      open: this.open,
      wake: this.wake,
      logger,
      pairing: () => readPairings(this.get("pairing_tokens")).get(name),
      savePairing: (pairing) => {
        const pairings = readPairings(this.get("pairing_tokens")).set(name, pairing);
        settingsManager.set(`${PREFIX}pairing_tokens`, writePairings(pairings));
        this.updateStatus();
      },
      onDescribed: (model, data, orders) =>
        deviceManager.upsertFromDiscovery(INTEGRATION_ID, INTEGRATION_ID, {
          friendlyName: name,
          manufacturer: "LG",
          ...(model ? { model } : {}),
          data,
          orders,
        }),
      onData: (data) => deviceManager.updateDeviceData(INTEGRATION_ID, name, data),
      onOnline: (online) => deviceManager.updateDeviceStatus(INTEGRATION_ID, name, online ? "online" : "offline"),
      onChange: () => this.updateStatus(),
    });
  }

  /** Connected as long as one TV is paired: Sowel holds the orders of an integration that is not. */
  private updateStatus(): void {
    if (this.tvs.some((tv) => tv.usable)) this.setStatus("connected");
    else this.setStatus(this.tvs.some((tv) => tv.refused) ? "error" : "disconnected");
  }

  private setStatus(status: IntegrationStatus): void {
    const was = this.status;
    this.status = status;
    if ((was === "connected") === (status === "connected")) return;
    this.deps.eventBus.emit({
      type: `system.integration.${status === "connected" ? "connected" : "disconnected"}`,
      integrationId: INTEGRATION_ID,
    });
  }

  private get(key: string): string | undefined {
    return this.deps.settingsManager.get(`${PREFIX}${key}`);
  }
}

export function createPlugin(deps: PluginDeps, open?: OpenSocket, wake?: typeof sendWake): LgWebosPlugin {
  return new LgWebosPlugin(deps, open, wake);
}
