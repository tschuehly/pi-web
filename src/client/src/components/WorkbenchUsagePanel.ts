import { LitElement, css, html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { request } from "../api/http";
import { INTERFACE_SCALE_CSS_PROPERTY, parseInterfaceScale } from "../interfaceScale";

type UsageWindow = { id: string; label: string; percentRemaining: number; resetsAt?: string };
type UsageProvider = { provider: string; label: string; plan?: string; status: string; error?: string; remedy?: string; refreshedAt?: string; windows: UsageWindow[]; credits?: string };
type UsageSnapshot = { generatedAt?: string; providers: UsageProvider[] };

/**
 * The top bar's provider-usage popover: Codex, Claude, Grok and Copilot subscription limits from
 * `GET /api/workbench/usage`, which Pi Workbench fetches with Pi's own sign-ins and caches. It reads
 * only while open, so a closed panel never spends a rate-limited usage request.
 */
@customElement("workbench-usage-panel")
export class WorkbenchUsagePanel extends LitElement {
  @state() private open = false;
  @state() private loading = false;
  @state() private snapshot: UsageSnapshot | undefined;
  @state() private error = "";
  @state() private anchorTop = 0;
  @state() private anchorRight = 0;
  private readVersion = 0;

  private readonly onDocumentClick = (event: MouseEvent): void => {
    if (!event.composedPath().includes(this)) this.close();
  };

  private readonly onWindowResize = (): void => { this.close(); };

  override disconnectedCallback(): void {
    document.removeEventListener("click", this.onDocumentClick);
    window.removeEventListener("resize", this.onWindowResize);
    super.disconnectedCallback();
  }

  override render() {
    return html`
      <button class="trigger" type="button" aria-haspopup="dialog" aria-expanded=${this.open} title="Provider usage" aria-label="Provider usage" @click=${() => { this.toggle(); }}>
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 18a8 8 0 1 1 16 0"/><path d="M12 18l4-6"/></svg>
      </button>
      ${this.open ? this.renderPopover() : nothing}
    `;
  }

  private renderPopover() {
    const providers = this.snapshot?.providers ?? [];
    return html`
      <div class="popover" role="dialog" aria-label="Provider usage" style="top: ${String(this.anchorTop)}px; right: ${String(this.anchorRight)}px; max-height: calc(var(--pi-workbench-viewport-height, 100vh) - ${String(this.anchorTop)}px - 12px);" @keydown=${(event: KeyboardEvent) => { this.onKeyDown(event); }}>
        <header>
          <h2>Provider usage</h2>
          <button type="button" class="refresh" ?disabled=${this.loading} @click=${() => { void this.read(true); }}>${this.loading ? "Refreshing…" : "Refresh"}</button>
        </header>
        ${this.error === "" ? nothing : html`<p class="error" role="alert">${this.error}</p>`}
        ${this.snapshot === undefined && this.loading ? html`<p class="muted">Reading usage…</p>` : nothing}
        ${providers.map((provider) => this.renderProvider(provider))}
        ${this.snapshot?.generatedAt === undefined ? nothing : html`<small>Read ${relativeTime(this.snapshot.generatedAt)}; kept for up to 10 minutes.</small>`}
      </div>
    `;
  }

  private renderProvider(provider: UsageProvider) {
    const fresh = provider.status === "fresh";
    return html`
      <section aria-label=${provider.label}>
        <h3>${provider.label}${provider.plan === undefined ? nothing : html` <span class="plan">${provider.plan}</span>`}</h3>
        ${fresh ? nothing : html`<p class=${provider.status === "auth_required" ? "muted" : "error"}>${statusText(provider)}</p>`}
        ${provider.windows.map((window) => {
          const used = Math.min(100, Math.max(0, 100 - window.percentRemaining));
          return html`
            <div class="window">
              <span class="window-label">${window.label}</span>
              <span class="bar" role="meter" aria-label=${`${provider.label} ${window.label} used`} aria-valuemin="0" aria-valuemax="100" aria-valuenow=${String(Math.round(used))}><span class=${used >= 90 ? "fill high" : "fill"} style="width: ${String(used)}%"></span></span>
              <span class="window-value">${String(Math.round(used))}%${window.resetsAt === undefined ? nothing : html` · resets ${resetText(window.resetsAt)}`}</span>
            </div>`;
        })}
        ${provider.credits === undefined ? nothing : html`<p class="muted">${provider.credits}</p>`}
      </section>
    `;
  }

  private toggle(): void {
    if (this.open) { this.close(); return; }
    const scale = parseInterfaceScale(document.documentElement.style.getPropertyValue(INTERFACE_SCALE_CSS_PROPERTY)) ?? 1;
    const rect = this.renderRoot.querySelector(".trigger")?.getBoundingClientRect();
    this.anchorTop = ((rect?.bottom ?? 0) + 6) / scale;
    this.anchorRight = Math.max(8, window.innerWidth - (rect?.right ?? window.innerWidth)) / scale;
    this.open = true;
    document.addEventListener("click", this.onDocumentClick);
    window.addEventListener("resize", this.onWindowResize);
    void this.read(false);
  }

  private close(): void {
    if (!this.open) return;
    this.open = false;
    this.readVersion++;
    this.loading = false;
    document.removeEventListener("click", this.onDocumentClick);
    window.removeEventListener("resize", this.onWindowResize);
    this.renderRoot.querySelector<HTMLButtonElement>(".trigger")?.focus();
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    this.close();
  }

  private async read(refresh: boolean): Promise<void> {
    const version = ++this.readVersion;
    this.loading = true;
    this.error = "";
    try {
      const snapshot = await request(`api/workbench/usage${refresh ? "?refresh=1" : ""}`, parseUsageSnapshot, { cache: "no-store" });
      if (version === this.readVersion) this.snapshot = snapshot;
    } catch (error) {
      if (version === this.readVersion) this.error = `Could not read provider usage: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      if (version === this.readVersion) this.loading = false;
    }
  }

  static override styles = css`
    :host { position: relative; display: inline-block; }
    .trigger { box-sizing: border-box; width: 26px; height: 26px; display: grid; place-items: center; padding: 0; border: 0; border-radius: 6px; background: none; color: var(--pi-muted); cursor: pointer; }
    .trigger:hover { color: var(--pi-text); background: var(--pi-surface-hover); }
    .trigger:focus-visible, button:focus-visible { outline: 2px solid var(--pi-accent); outline-offset: 2px; }
    .trigger svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    .popover { position: fixed; z-index: 20; box-sizing: border-box; width: min(320px, calc(var(--pi-workbench-viewport-width, 100vw) - 24px)); overflow-y: auto; display: grid; gap: 12px; padding: 12px; border: 1px solid var(--pi-border); border-radius: 10px; background: var(--pi-surface); box-shadow: 0 12px 30px var(--pi-shadow); color: var(--pi-text); font: 13px system-ui, sans-serif; }
    header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    h2 { margin: 0; font-size: 12px; font-weight: 700; text-transform: uppercase; }
    h3 { margin: 0 0 4px; font-size: 13px; font-weight: 600; }
    .plan { color: var(--pi-muted); font-weight: 400; }
    section { display: grid; gap: 4px; }
    .window { display: grid; grid-template-columns: 64px 1fr; gap: 2px 8px; align-items: center; }
    .window-label { color: var(--pi-muted); }
    .bar { height: 6px; border-radius: 3px; background: var(--pi-border-muted, var(--pi-border)); overflow: hidden; }
    .fill { display: block; height: 100%; background: var(--pi-accent); }
    .fill.high { background: var(--pi-error, var(--pi-accent)); }
    .window-value { grid-column: 2; color: var(--pi-muted); font-size: 12px; }
    p { margin: 0; }
    .muted, small { color: var(--pi-muted); }
    .error { color: var(--pi-error, var(--pi-text)); }
    .refresh { min-height: var(--pi-control-min-size); border: 1px solid var(--pi-border); border-radius: 7px; background: var(--pi-bg); color: var(--pi-text); cursor: pointer; }
    .refresh:disabled { opacity: .55; cursor: default; }
  `;
}

function statusText(provider: UsageProvider): string {
  if (provider.status === "auth_required") return provider.remedy === undefined ? "Sign in needed." : `Sign in needed: ${provider.remedy}`;
  const last = provider.windows.length > 0 && provider.refreshedAt !== undefined ? ` Showing values from ${relativeTime(provider.refreshedAt)}.` : "";
  return `${provider.error ?? `Usage ${provider.status}.`}${last}`;
}

function resetText(iso: string): string {
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return iso;
  if (ms <= 0) return "now";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `in ${String(minutes)} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `in ${String(hours)} h ${String(minutes % 60)} min`;
  return new Date(iso).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}

function relativeTime(iso: string): string {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes)) return iso;
  return minutes <= 0 ? "just now" : `${String(minutes)} min ago`;
}

const text = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;

/** The Workbench snapshot (quota-axi's shape plus display labels); alias rows such as `codex` repeat another provider. */
export function parseUsageSnapshot(value: unknown): UsageSnapshot {
  const body = value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
  const providers = Array.isArray(body["providers"]) ? body["providers"] as unknown[] : [];
  return {
    generatedAt: text(body["generatedAt"]),
    providers: providers.flatMap((entry): UsageProvider[] => {
      if (entry === null || typeof entry !== "object") return [];
      const row = entry as Record<string, unknown>;
      const provider = text(row["provider"]);
      if (provider === undefined || row["aliasOf"] !== undefined) return [];
      const stateValue = row["state"] !== null && typeof row["state"] === "object" ? row["state"] as Record<string, unknown> : {};
      const windows = Array.isArray(row["windows"]) ? row["windows"] as unknown[] : [];
      return [{
        provider,
        label: text(row["label"]) ?? provider,
        plan: text(row["plan"]),
        status: text(stateValue["status"]) ?? "unavailable",
        error: text(stateValue["error"]),
        remedy: text(stateValue["remedy"]),
        refreshedAt: text(stateValue["refreshedAt"]),
        credits: text(row["credits"]),
        windows: windows.flatMap((candidate): UsageWindow[] => {
          if (candidate === null || typeof candidate !== "object") return [];
          const window = candidate as Record<string, unknown>;
          const remaining = window["percentRemaining"];
          const id = text(window["id"]);
          return typeof remaining === "number" && Number.isFinite(remaining) && id !== undefined
            ? [{ id, label: text(window["label"]) ?? id, percentRemaining: remaining, resetsAt: text(window["resetsAt"]) }]
            : [];
        }),
      }];
    }),
  };
}

declare global {
  interface HTMLElementTagNameMap {
    "workbench-usage-panel": WorkbenchUsagePanel;
  }
}
