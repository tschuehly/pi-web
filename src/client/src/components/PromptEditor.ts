import { defaultKeymap, history, historyKeymap, indentWithTab, insertNewlineAndIndent } from "@codemirror/commands";
import { deleteMarkupBackward, insertNewlineContinueMarkup } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState, Compartment, Prec } from "@codemirror/state";
import { Decoration, drawSelection, EditorView, keymap, placeholder, WidgetType } from "@codemirror/view";
import { indentOnInput, indentUnit } from "@codemirror/language";
import { stylesheetIntegrationCapability } from "../plugins/styles";
import { LitElement, html, nothing, type PropertyValues, type TemplateResult } from "lit";
import { customElement, property, query, state } from "lit/decorators.js";
import { api, DEFAULT_WORKSPACE_ATTACHMENTS_FOLDER, type PromptAttachment, type SessionModel, type SessionStatus, type SlashCommand } from "../api";
import { chatSupports, type PromptAttachmentDelivery } from "../../../shared/apiTypes";
import {
  capturePromptAttachments,
  dataTransferHasFiles,
  effectivePromptAttachmentDelivery,
  filesFromDataTransfer,
  isInlinePromptAttachment,
  promptAttachmentsCanUseInlineDelivery,
  READ_FAILURE_MESSAGE,
  readFileAsBase64,
} from "../promptAttachmentCapture";
import { isSupportedImageMimeType, removeImageReferenceTokensFromText } from "../../../shared/promptAttachments";
import { inputModeForDraft, inputModesEqual, type InputMode } from "../inputModes";
import { machineSessionKey } from "../machineKeys";
import { activitySummary, WORKING_MODE_STATUS_KEY, type WorkingModeState } from "../extensionStatusSnapshots";
import type { StagedPromptChip } from "../promptChips";
import { editOutsideReplyQuotes, replyQuoteFolding, replyQuoteInsertion, type ReplyQuote } from "../replyQuotes";
import { detectPromptCompletionTrigger, type PromptCompletionTrigger } from "../promptCompletions";
import { promptArgumentHintExtension, setPromptArgumentHint } from "../promptArgumentHint";
import { clearDraft, loadDraft, saveDraft, type DraftStorage } from "../promptDraftStorage";
import {
  clearStagedAttachments,
  emptyStagedAttachmentDraft,
  loadStagedAttachmentDraft,
  resolveStagedAttachmentKey,
  saveStagedAttachments,
  type PendingAttachment,
} from "../promptAttachmentStaging";
import { loadAttachmentDelivery, saveAttachmentDelivery } from "../attachmentPreferences";
import { createMobilePromptEnterMedia, promptStreamingBehaviorForEnter, shouldUsePromptEnterShiftShortcut } from "../promptEnterBehavior";
import { composerKeyboardSubmissionEnabled, composerSendShortcut, matchesComposerSend } from "../composerShortcuts";
import type { ShortcutPreferenceConfig } from "../keyboardShortcuts";
import { promptEditorStyles, type CompletionItem } from "./shared";
import { AnchoredPopupController, cssZoom } from "./anchoredPopup";
import {
  renderActivityIcon,
  renderAttachIcon,
  renderCameraIcon,
  renderPhotosIcon,
  renderRemoveIcon,
  renderSendIcon,
  renderQueueIcon,
  renderSteerIcon,
  renderStopIcon,
} from "./promptEditorIcons";
import "./FullAccessToggle";
import "./WorkingModeControls";
import "./ModelEffortPicker";
import { formatCost, formatTokenCount } from "../utils/format";
import { INTERFACE_SCALE_CSS_PROPERTY } from "../interfaceScale";
import "./AutocompleteMenu";
import { renderBuiltinTabIcon } from "./tabIcons";
import { filesHighlighting, markdownWithCodeLanguages } from "./workbenchFilesEditor";

/** Composer keys whose send the server has not yet answered, in this window; a failure restores the prompt here. */
const unacknowledgedSends = new Map<string, number>();

export function hasUnacknowledgedSend(machineId: string, sessionId: string): boolean {
  return unacknowledgedSends.has(resolveStagedAttachmentKey(machineSessionKey(machineId, sessionId)));
}

export const PROMPT_EDITOR_MIN_HEIGHT = 44;
export const PROMPT_EDITOR_MAX_HEIGHT = 640;
const EDITOR_RESIZE_KEYS = new Set(["ArrowUp", "ArrowDown", "Home", "End", "Enter"]);

export function promptEditorMaximumHeight(viewportHeight: number, interfaceScale: number, nonEditorChromeHeight = 0): number {
  const scale = Number.isFinite(interfaceScale) && interfaceScale > 0 ? interfaceScale : 1;
  const composerHeight = viewportHeight / scale / 2;
  return Math.max(PROMPT_EDITOR_MIN_HEIGHT, Math.min(PROMPT_EDITOR_MAX_HEIGHT, composerHeight - Math.max(0, nonEditorChromeHeight)));
}

export function promptEditorDragHeight(startHeight: number, startY: number, currentY: number, interfaceScale: number, maximumHeight: number): number {
  const scale = Number.isFinite(interfaceScale) && interfaceScale > 0 ? interfaceScale : 1;
  return clampNumber(startHeight + (startY - currentY) / scale, PROMPT_EDITOR_MIN_HEIGHT, maximumHeight);
}

// Image inputs let mobile browsers offer photo-library sources; capture is a
// separate camera preference, not a guarantee of a specific native chooser.
// https://web.dev/articles/media-capturing-images
// Keep the direct file dialog for fine-pointer devices, regardless of width.
const ATTACH_SOURCE_MENU_MEDIA_QUERY = "(pointer: coarse)";

function createAttachSourceMenuMedia(): Pick<MediaQueryList, "matches"> | undefined {
  return typeof window !== "undefined" && "matchMedia" in window ? window.matchMedia(ATTACH_SOURCE_MENU_MEDIA_QUERY) : undefined;
}

// Text nodes inside contenteditable can become iOS keyboard context, even in
// non-editable placeholder widgets. Render the hint with CSS-generated content.
function createPromptPlaceholder(text: string): HTMLElement {
  const hint = document.createElement("span");
  hint.className = "prompt-placeholder";
  hint.dataset["placeholder"] = text;
  return hint;
}

// Dense: the icons overlay the input's bottom-right corner; this empty box at the document's end keeps the last line
// clear of them, wrapping to a line of its own only when the last line has no room. CSS sizes it; non-dense hides it.
class TrailingIconSpace extends WidgetType {
  override eq(): boolean {
    return true;
  }
  override toDOM(): HTMLElement {
    const space = document.createElement("span");
    space.className = "cm-dense-trailing-space";
    space.setAttribute("aria-hidden", "true");
    return space;
  }
}
const trailingIconSpace = EditorView.decorations.compute(["doc"], (state) =>
  state.doc.length === 0 ? Decoration.none : Decoration.set(Decoration.widget({ widget: new TrailingIconSpace(), side: 1 }).range(state.doc.length)),
);

type PromptSendArgs = [
  text: string,
  streamingBehavior?: "steer" | "followUp",
  attachments?: PromptAttachment[],
  delivery?: PromptAttachmentDelivery,
  folder?: string,
  chips?: readonly StagedPromptChip[],
];
// Existing composer consumers may still send fire-and-forget; only a boolean
// promise confirms the new chip-bearing submission path.
type PromptSendHandler = ((...args: PromptSendArgs) => void | Promise<void>) | ((...args: PromptSendArgs) => Promise<boolean>);

@customElement("prompt-editor")
export class PromptEditor extends LitElement {
  constructor() {
    super();
    stylesheetIntegrationCapability.createController(this);
  }

  @property({ type: Boolean }) disabled = false;
  @property({ attribute: false }) shortcuts: ShortcutPreferenceConfig = {};
  @property() defaultStreamingBehavior: "steer" | "followUp" = "steer";
  @property() sessionId?: string;
  @property({ attribute: false }) draftStorage?: DraftStorage;
  @property() cwd?: string;
  @property() machineId = "local";
  /**
   * Workspace-effective folder for the "save to folder" attachment delivery.
   * Shown in the delivery label and sent explicitly with the save request, so
   * the save destination is always the folder the label advertised.
   */
  @property() attachmentsFolder = DEFAULT_WORKSPACE_ATTACHMENTS_FOLDER;
  @property({ attribute: false }) chatNavigation: TemplateResult | undefined;
  @property({ type: Boolean }) canSteer = false;
  @property({ type: Boolean }) isCompacting = false;
  @property({ type: Boolean }) canStop = false;
  @property({ attribute: false }) status?: SessionStatus;
  @property({ attribute: false }) workingModeTranscriptSelection?: WorkingModeState;
  @property({ type: Boolean, reflect: true, attribute: "show-usage" }) showUsage = false;
  @property({ type: Number }) warningCount = 0;
  /**
   * A grid tile's compact composer: one full-width field holding attachment chips, a one-line input that grows, then at its
   * right edge the model icon (model · effort in its tooltip), the context ring (numbers and cost in its tooltip), the Working Mode icons, the Activity badge, and attach/send/stop (stop only while
   * there is work to stop).
   */
  @property({ type: Boolean, reflect: true }) dense = false;
  /** Dense only: the Activity badge, shown while the roster has entries, toggles the roster above the composer. */
  @property({ attribute: false }) onToggleActivity?: () => void;
  @property({ type: Boolean }) activityExpanded = false;
  @property({ type: Boolean }) sending = false;
  /** The Chat's host is still starting: typing stays open, Send waits. */
  @property({ type: Boolean }) starting = false;
  @property({ attribute: false }) promptChips: readonly StagedPromptChip[] = [];
  @property({ attribute: false }) onRemoveChip?: (chip: StagedPromptChip) => void;
  @property({ attribute: false }) onSend?: PromptSendHandler;
  @property({ attribute: false }) onStop?: () => void;
  /** Thinking levels the current model supports, for the model and effort popover. */
  @property({ attribute: false }) thinkingLevels: readonly string[] = [];
  @property({ attribute: false }) loadModels?: () => Promise<readonly SessionModel[]>;
  @property({ attribute: false }) onSetModel?: (provider: string, modelId: string) => unknown;
  @property({ attribute: false }) onSetThinkingLevel?: (level: string) => unknown;
  @property({ attribute: false }) onRunCommand?: (command: string) => void | Promise<void>;
  @query("footer") private footer?: HTMLElement;
  @query(".editor-resize-handle") private editorResizeHandle?: HTMLElement;
  @query(".markdown-editor") private editorHost?: HTMLDivElement;
  @query(".attachment-input") private attachmentInput?: HTMLInputElement;
  @query(".attachment-image-input") private attachmentImageInput?: HTMLInputElement;
  @query(".attachment-camera-input") private attachmentCameraInput?: HTMLInputElement;
  @query(".attach-source-panel") private attachSourcePanel?: HTMLDivElement;
  @query(".attach-button") private attachButton?: HTMLButtonElement;
  // `draft` is the live document text but is intentionally NOT reactive: it
  // changes on every keystroke and the visible text is owned by CodeMirror, not
  // by Lit's render. Re-rendering the surrounding template on each keystroke is
  // wasted work and, on iOS, can interrupt an in-progress touch gesture (the
  // long-press edit/paste callout). Only `currentInputMode` (shell vs. normal)
  // is reactive, since that is the only draft-derived value the template shows.
  private draft = "";
  @state() private currentInputMode: InputMode = { kind: "normal" };
  @state() private completions: CompletionItem[] = [];
  @state() private selectedIndex = 0;
  private completionNavigated = false;
  @state() private attachments: readonly PendingAttachment[] = [];
  @state() private attachmentDelivery: PromptAttachmentDelivery = loadAttachmentDelivery();
  @state() private attachmentError: string | undefined = undefined;
  @state() private chipSendingKey: string | undefined = undefined;
  @state() private chipError: string | undefined = undefined;
  @state() private attachmentMenuOpen = false;
  @state() private attachSourceOpen = false;
  private readonly attachPopup = new AnchoredPopupController(this, () => {
    if (!this.attachSourceOpen || !this.attachButton || !this.attachSourcePanel) return undefined;
    return {
      anchor: this.attachButton,
      panel: this.attachSourcePanel,
      onClose: () => {
        this.attachSourceOpen = false;
      },
      options: { minWidth: 210 },
    };
  });
  private attachmentSeq = 0;
  private nextImageReference = 1;
  private pendingImageReferences: readonly string[] = [];
  private draftGeneration = 0;
  private knownCommandNames = new Set<string>();
  private commandCatalogRequest: Promise<SlashCommand[]> | undefined;
  private requestVersion = 0;
  private completionResultVersion = 0;
  private completionResultTrigger: string | undefined;
  private editor: EditorView | undefined;
  private readonly editableCompartment = new Compartment();
  private readonly readOnlyCompartment = new Compartment();
  private readonly placeholderCompartment = new Compartment();
  private readonly mobilePromptEnterMedia = createMobilePromptEnterMedia();
  private explicitShiftKeyActive = false;
  // Manual size belongs only to this mounted Chat composer: sends and in-place
  // session changes preserve it; disconnect/remount and page reload reset it.
  private manualEditorHeight: number | undefined;
  private editorHeightObserver: ResizeObserver | undefined;
  private trailingIconsObserver: ResizeObserver | undefined;
  private trailingIconsHeight = 0;
  private resizePointer: { id: number; startY: number; startHeight: number; scale: number; restoreEditorFocus: boolean } | undefined;
  private lastTouchTapAt: number | undefined;
  private readonly onResizeViewport = (): void => {
    this.reconcileEditorHeight();
  };

  protected override willUpdate(changed: PropertyValues<this>) {
    if (this.busy || changed.has("sessionId") || changed.has("machineId")) this.attachSourceOpen = false;
    if (!changed.has("sessionId") && !changed.has("machineId")) return;
    // Every edit already wrote through; saving again on leave would overwrite what another window stored meanwhile.
    const currentKey = draftStorageKey(this.machineId, this.sessionId);
    const staged = currentKey !== undefined ? loadStagedAttachmentDraft(currentKey) : emptyStagedAttachmentDraft();
    this.attachments = staged.attachments;
    this.attachmentSeq = Math.max(this.attachmentSeq, ...staged.attachments.map((attachment) => attachmentIdSequence(attachment.id)));
    this.nextImageReference = staged.nextImageReference;
    this.pendingImageReferences = staged.pendingImageReferences;
    this.draftGeneration = staged.generation;
    this.draft = sanitizeDraftImageReferences(
      currentKey !== undefined ? loadDraft(currentKey, this.draftStorage) : "",
      this.attachments,
      this.pendingImageReferences,
    );
    this.attachmentError = undefined;
    this.knownCommandNames.clear();
    this.commandCatalogRequest = undefined;
    this.requestVersion += 1;
    this.chipError = undefined;
    this.currentInputMode = inputModeForDraft(this.draft);
    this.completions = [];
    this.selectedIndex = 0;
  }

  protected override shouldUpdate(changed: PropertyValues<this>): boolean {
    // Status updates churn once per token during streaming and hand us a fresh
    // object reference each time. When nothing else changed, only re-render if a
    // status field the template actually displays differs, so streaming does not
    // disturb the editor DOM (and any in-progress touch gesture survives).
    if (changed.has("status") && changed.size === 1) {
      return !sessionStatusRenderEqual(changed.get("status"), this.status, this.showUsage, this.dense && this.onToggleActivity !== undefined);
    }
    return true;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener("resize", this.onResizeViewport);
    window.visualViewport?.addEventListener("resize", this.onResizeViewport);
    void this.updateComplete.then(() => {
      if (this.isConnected) this.createEditor();
    });
  }

  override firstUpdated(): void {
    this.createEditor();
  }

  private get busy(): boolean {
    return this.disabled || this.sending || this.starting || this.chipSendingKey === this.composerKey();
  }

  protected override updated(changed: PropertyValues) {
    this.observeTrailingIcons();
    if (changed.has("disabled")) this.updateEditorDisabledState();
    if (changed.has("dense")) this.editor?.dispatch({ effects: this.placeholderCompartment.reconfigure(this.placeholder()) });
    if (changed.has("sessionId") || changed.has("machineId")) this.syncEditorDoc();
  }

  override disconnectedCallback(): void {
    this.attachSourceOpen = false;
    window.removeEventListener("resize", this.onResizeViewport);
    window.visualViewport?.removeEventListener("resize", this.onResizeViewport);
    this.editorHeightObserver?.disconnect();
    this.editorHeightObserver = undefined;
    this.trailingIconsObserver?.disconnect();
    this.trailingIconsObserver = undefined;
    this.editor?.destroy();
    this.editor = undefined;
    this.manualEditorHeight = undefined;
    this.resizePointer = undefined;
    this.lastTouchTapAt = undefined;
    super.disconnectedCallback();
  }

  override render() {
    const shellInputMode = this.promptChips.length === 0 && this.currentInputMode.kind === "shell" ? this.currentInputMode : undefined;
    const shellMode = shellInputMode !== undefined;
    // A Durable Chat hides what its host does not support yet; shell input stays visible but cannot be sent.
    const attachable = chatSupports(this.status, "attachments");
    const shellBlocked = shellMode && !chatSupports(this.status, "shell");
    const steersInput = this.defaultSendBehavior() === "steer";
    const alternate = this.canSteer && !this.isCompacting ? (steersInput ? "followUp" : "steer") : undefined;
    const queuesInput = this.canSteer || this.isCompacting;
    const busy = this.busy;
    const sourceMenu = createAttachSourceMenuMedia()?.matches === true;
    const maximumHeight = this.maximumEditorHeight();
    const currentHeight = this.currentEditorHeight(maximumHeight);
    const editorHeightStyle = `--prompt-editor-maximum-height: ${String(maximumHeight)}px${this.manualEditorHeight === undefined ? "" : `; --prompt-editor-manual-height: ${String(this.manualEditorHeight)}px`}`;
    const resizeHandle = html`
        <div
          class="editor-resize-handle"
          role="separator"
          aria-label="Resize message editor temporarily; Enter resets automatic height"
          aria-orientation="horizontal"
          aria-valuemin=${String(PROMPT_EDITOR_MIN_HEIGHT)}
          aria-valuemax=${String(Math.round(maximumHeight))}
          aria-valuenow=${String(Math.round(currentHeight))}
          aria-valuetext=${`${String(Math.round(currentHeight))} pixels, ${this.manualEditorHeight === undefined ? "automatic" : "manual"} height`}
          title="Temporary size lasts until Chat closes or reloads. Drag or use arrows; Enter resets."
          tabindex="0"
          @pointerdown=${(event: PointerEvent) => {
            this.startEditorResize(event);
          }}
          @pointermove=${(event: PointerEvent) => {
            this.moveEditorResize(event);
          }}
          @pointerup=${(event: PointerEvent) => {
            this.finishEditorResize(event);
          }}
          @pointercancel=${(event: PointerEvent) => {
            this.cancelEditorResize(event);
          }}
          @dblclick=${() => {
            this.resetEditorHeight();
          }}
          @keydown=${(event: KeyboardEvent) => {
            this.handleEditorResizeKey(event);
          }}
        ></div>
      `;
    const editor = html`
        <div class="editor-wrap">
          <div class=${`markdown-editor${this.disabled ? " markdown-editor-disabled" : ""}${this.manualEditorHeight === undefined ? "" : " markdown-editor-manual-height"}`} style=${editorHeightStyle} aria-label="Message pi" aria-disabled=${this.disabled ? "true" : "false"}></div>
          ${this.chatNavigation === undefined || this.dense ? null : html`<div class="editor-chat-navigation">${this.chatNavigation}</div>`}
          <input class="attachment-input" type="file" multiple hidden @change=${(event: Event) => {
            void this.handleFileInput(event);
          }} />
          <input class="attachment-image-input" type="file" multiple accept="image/*" hidden @change=${(event: Event) => {
            void this.handleFileInput(event);
          }} />
          <input class="attachment-camera-input" type="file" accept="image/*" capture="environment" hidden @change=${(event: Event) => {
            void this.handleFileInput(event);
          }} />
          <div id="attach-source-panel" class="attach-source-panel ui-menu" popover="auto" role="group" aria-label="Attachment source">
            <button type="button" class="ui-button ui-menu-item" ?disabled=${busy} title="Choose from your photo library" @click=${() => {
              this.openAttachmentPicker(this.attachmentImageInput);
            }}><span class="attach-source-icon" aria-hidden="true">${renderPhotosIcon()}</span><span class="attach-source-label">Photos</span></button>
            <button type="button" class="ui-button ui-menu-item" ?disabled=${busy} title="Take a new photo" @click=${() => {
              this.openAttachmentPicker(this.attachmentCameraInput);
            }}><span class="attach-source-icon" aria-hidden="true">${renderCameraIcon()}</span><span class="attach-source-label">Camera</span></button>
            <button type="button" class="ui-button ui-menu-item" ?disabled=${busy} title="Browse documents and other files" @click=${() => {
              this.openAttachmentPicker(this.attachmentInput);
            }}><span class="attach-source-icon" aria-hidden="true">${renderAttachIcon()}</span><span class="attach-source-label">Files</span></button>
          </div>
          ${shellBlocked ? html`<div class="mode-hint">Shell commands are not available in this Chat yet</div>` : shellMode ? html`<div class="mode-hint">Shell command${shellInputMode.excludeFromContext ? " · excluded from context" : ""}</div>` : null}
          ${this.isCompacting && !shellMode ? html`<div class="mode-hint">Compacting history · message will be queued</div>` : null}
          ${this.starting ? html`<div class="mode-hint" role="status">Starting…</div>` : null}
          ${this.renderPromptChips()}
          ${this.dense ? null : this.renderAttachments()}
          <autocomplete-menu .onClose=${() => {
            this.closeCompletions();
          }} .items=${this.currentCompletions()} .selectedIndex=${this.selectedIndex} .onPick=${(item: CompletionItem) => {
            this.pick(item);
          }}></autocomplete-menu>
        </div>
      `;
    const composerActions = html`
          <div class="composer-actions">
            ${
              attachable
                ? html`<button type="button" class="icon-button attach-button" ?disabled=${busy} title="Attach files" aria-label="Attach files" aria-controls=${sourceMenu ? "attach-source-panel" : nothing} aria-expanded=${sourceMenu ? String(this.attachSourceOpen) : nothing} @click=${() => {
                    this.handleAttachClick();
                  }}>${renderAttachIcon()}</button>`
                : null
            }
            <button type="button" class="icon-button send-button" ?disabled=${busy || shellBlocked} title=${steersInput ? "Steer at the next available boundary" : queuesInput ? "Queue until the current activity finishes" : "Send message"} aria-label=${steersInput ? "Steer current response" : queuesInput ? "Queue message" : "Send message"} @click=${() => {
              this.send(steersInput ? "steer" : "followUp");
            }}>${steersInput ? renderSteerIcon() : queuesInput ? renderQueueIcon() : renderSendIcon()}</button>
            ${
              alternate === "followUp"
                ? html`<button type="button" class="icon-button queue-button" ?disabled=${busy} title="Queue until the current response finishes" aria-label="Queue follow-up" @click=${() => {
                    this.send("followUp");
                  }}>${renderQueueIcon()}</button>`
                : null
            }
            ${
              alternate === "steer"
                ? html`<button type="button" class="icon-button steer-button" ?disabled=${busy} title="Steer the current response before the next model call" aria-label="Steer current response" @click=${() => {
                    this.send("steer");
                  }}>${renderSteerIcon()}</button>`
                : null
            }
            ${this.dense && !this.canStop ? null : html`<button type="button" class="icon-button stop-button" ?disabled=${this.disabled || !this.canStop} title=${this.canStop ? "Stop current work" : "Nothing running"} aria-label="Stop current work" @click=${() => this.onStop?.()}>${renderStopIcon()}</button>`}
          </div>
      `;
    const meta = html`
          ${this.renderCompactStatus()}
          ${this.showUsage ? this.renderUsage() : null}
          <working-mode-controls ?compact=${this.dense} .status=${this.status} .transcriptSelection=${this.workingModeTranscriptSelection} .onRunCommand=${this.onRunCommand}></working-mode-controls>
          <full-access-toggle ?compact=${this.dense} .status=${this.status} .onRunCommand=${this.onRunCommand}></full-access-toggle>
      `;
    return html`
      <footer class=${shellMode ? "shell-mode" : ""} @paste=${(event: ClipboardEvent) => {
        void this.handlePaste(event);
      }} @dragover=${(event: DragEvent) => {
        this.handleDragOver(event);
      }} @drop=${(event: DragEvent) => {
        void this.handleDrop(event);
      }}>
        ${resizeHandle}
        <div class="input-row">${this.dense ? this.renderDenseAttachments() : null}${editor}${this.dense ? html`<div class="dense-meta">${meta}</div>${this.renderActivityBadge()}${composerActions}` : null}</div>
        ${this.dense ? null : html`<div class="actions">${meta}${composerActions}</div>`}
      </footer>
    `;
  }

  focusInput() {
    this.editor?.focus();
  }

  /** Reply to a Chat selection: the quote lands at the cursor as its own collapsed blockquote, ready for the answer below it. */
  insertReplyQuote(quote: ReplyQuote): void {
    const at = this.editor?.state.selection.main.head ?? this.draft.length;
    this.dispatchDraftChange(at, at, replyQuoteInsertion(this.draft.slice(0, at), quote));
  }

  prependText(text: string): void {
    this.replaceText(this.draft === "" ? text : `${text}\n\n${this.draft}`);
  }

  replaceText(text: string): void {
    this.draft = text;
    const key = draftStorageKey(this.machineId, this.sessionId);
    if (key !== undefined) saveDraft(key, text, this.draftStorage);

    const editor = this.editor;
    if (editor !== undefined) {
      const current = editor.state.doc.toString();
      editor.dispatch({
        ...(current === text ? {} : { changes: { from: 0, to: current.length, insert: text } }),
        selection: EditorSelection.cursor(text.length),
      });
    }

    // Invalidate completion requests started for either the previous document or
    // the replacement dispatch, then return the editor to a clean completion state.
    this.requestVersion += 1;
    this.currentInputMode = inputModeForDraft(text);
    this.completions = [];
    this.selectedIndex = 0;
  }

  /** Get the underlying CM6 EditorView, or undefined if not yet mounted. */
  get view(): EditorView | undefined {
    return this.editor;
  }

  private renderCompactStatus() {
    if (this.status === undefined) return null;
    return html`<model-effort-picker ?compact=${this.dense} .status=${this.status} .thinkingLevels=${this.thinkingLevels} .loadModels=${this.loadModels} .onSetModel=${this.onSetModel} .onSetThinkingLevel=${chatSupports(this.status, "thinking") ? this.onSetThinkingLevel : undefined}></model-effort-picker>`;
  }

  private renderActivityBadge() {
    if (this.onToggleActivity === undefined) return null;
    const { count, label } = activitySummary(this.status);
    if (count === 0) return null;
    return html`<button type="button" class="activity-badge" title=${label} aria-label=${`Activity: ${label}`} aria-expanded=${this.activityExpanded ? "true" : "false"} @click=${() => this.onToggleActivity?.()}>${renderActivityIcon()}<span aria-hidden="true">${count}</span></button>`;
  }

  private renderUsage() {
    const status = this.status;
    if (status === undefined) return null;
    const context = status.contextUsage;
    const exactContextPercent = context?.percent === null || context?.percent === undefined ? undefined : String(context.percent);
    const percent =
      context === undefined
        ? undefined
        : (context.percent ?? (context.tokens === null || context.contextWindow <= 0 ? undefined : (context.tokens / context.contextWindow) * 100));
    const contextText =
      context === undefined
        ? "Context unknown"
        : `${context.tokens === null ? "?" : formatTokenCount(context.tokens)}${this.dense ? "/" : " / "}${formatTokenCount(context.contextWindow)}`;
    const contextLabel =
      context === undefined
        ? "Context usage unavailable"
        : context.tokens === null
          ? `Context used tokens unavailable; window: ${String(context.contextWindow)} tokens`
          : `Context: ${String(context.tokens)} of ${String(context.contextWindow)} tokens used${exactContextPercent === undefined ? "" : ` (${exactContextPercent}%)`}`;
    const inputLabel = `Input tokens: ${String(status.tokens.input)}`;
    const outputLabel = `Output tokens: ${String(status.tokens.output)}`;
    const costLabel = `Session cost: $${String(status.cost)}`;
    const level = percent === undefined ? "" : percent >= 90 ? " context-danger" : percent >= 70 ? " context-warning" : "";
    const metric = (name: string, visible: unknown, exact: string, title = exact) =>
      html`<li data-usage=${name} title=${title}><span aria-hidden="true">${visible}</span><span class="visually-hidden">${exact}</span></li>`;
    // Input and output are cumulative session counters with little per-turn decision value: they stay
    // exact in the context meter's tooltip and in screen-reader text instead of taking row width.
    return html`
      <ul class="usage" aria-label="Session usage">
        <li data-usage="input" class="visually-hidden">${inputLabel}</li>
        <li data-usage="output" class="visually-hidden">${outputLabel}</li>
        ${metric("context", html`<span class=${`context-meter${level}`}>${contextText}</span>`, contextLabel, `${contextLabel}\n${inputLabel}\n${outputLabel}${this.dense ? `\n${costLabel}` : ""}`)}
        ${this.dense ? html`<li data-usage="cost" class="visually-hidden">${costLabel}</li>` : metric("cost", formatCost(status.cost), costLabel)}
        ${this.warningCount > 0 ? metric("warnings", `Warnings ${String(this.warningCount)}`, `Session warnings: ${String(this.warningCount)}`) : null}
        ${status.pendingMessageCount > 0 ? metric("queued", `Queued ${String(status.pendingMessageCount)}`, `Queued messages: ${String(status.pendingMessageCount)}`) : null}
      </ul>
    `;
  }

  private renderPromptChips() {
    if (this.promptChips.length === 0 && this.chipError === undefined) return null;
    return html`
      <div class="prompt-chips" aria-label="Pending context">
        ${this.promptChips.map(
          (chip) => html`
          <div class="prompt-chip" title=${chip.text}>
            <span>${chip.label}</span>
            <button type="button" aria-label=${`Remove ${chip.label}`} ?disabled=${this.disabled} @click=${() => this.onRemoveChip?.(chip)}>${renderRemoveIcon()}</button>
          </div>
        `,
        )}
        ${this.chipError === undefined ? null : html`<div class="chip-error" role="alert">${this.chipError}</div>`}
      </div>
    `;
  }

  private renderAttachments() {
    if (this.attachments.length === 0 && this.attachmentError === undefined) return null;
    const canUseInlineDelivery = promptAttachmentsCanUseInlineDelivery(this.attachments);
    const delivery = this.effectiveAttachmentDelivery();
    return html`
      <div class="attachments" aria-label="Pending attachments">
        ${this.attachments.map(
          (attachment) => html`
          <div class=${`attachment-chip ${isInlinePromptAttachment(attachment) ? "attachment-chip-image" : "attachment-chip-file"}`} title=${attachment.kind === "image" ? `${attachment.reference} ${attachment.name}` : attachment.name}>
            ${this.renderAttachmentPreview(attachment)}
            <button type="button" class="attachment-remove" title=${attachment.kind === "image" ? `Remove ${attachment.reference} image` : "Remove attachment"} aria-label=${attachment.kind === "image" ? `Remove ${attachment.reference} image ${attachment.name}` : `Remove ${attachment.name}`} @click=${() => {
              this.removeAttachment(attachment.id);
            }}>×</button>
          </div>
        `,
        )}
        ${this.attachments.length > 0 ? this.renderDeliverySelect(canUseInlineDelivery, delivery) : null}
        ${this.attachmentError !== undefined ? html`<div class="attachment-error">${this.attachmentError}</div>` : null}
      </div>
    `;
  }

  private renderDeliverySelect(canUseInlineDelivery: boolean, delivery: PromptAttachmentDelivery) {
    return html`
      <label class="attachment-delivery" title=${canUseInlineDelivery ? "How attachments are delivered to the agent" : "General files are saved and mentioned from the workspace"}>
        <select .value=${delivery} @change=${(event: Event) => {
          this.changeDelivery(event);
        }}>
          <option value="inline" ?disabled=${!canUseInlineDelivery}>Attach to message${canUseInlineDelivery ? "" : " (images only)"}</option>
          <option value="folder">${attachmentFolderDeliveryLabel(this.attachmentsFolder)}</option>
        </select>
      </label>
    `;
  }

  /** Dense: ~24px chips inline before the input; a chip opens the delivery choice. */
  private renderDenseAttachments() {
    if (this.attachments.length === 0 && this.attachmentError === undefined) return null;
    const open = this.attachmentMenuOpen && this.attachments.length > 0;
    return html`
      <div class="attachments" aria-label="Pending attachments" @keydown=${(event: KeyboardEvent) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          this.attachmentMenuOpen = false;
        }
      }}>
        ${this.attachments.map(
          (attachment) => html`
          <span class="attachment-chip">
            <button type="button" class="attachment-open" aria-haspopup="true" aria-expanded=${String(open)} title=${`${attachment.kind === "image" ? `${attachment.reference} ` : ""}${attachment.name} · delivery options`} @click=${() => {
              this.attachmentMenuOpen = !this.attachmentMenuOpen;
            }}>
              ${
                attachment.kind === "image" && isInlinePromptAttachment(attachment)
                  ? html`<img src=${`data:${attachment.mimeType};base64,${attachment.data}`} alt=${`${attachment.reference} image ${attachment.name}`} />`
                  : html`<span class="attachment-file-preview">${fileExtensionLabel(attachment.name)}</span>`
              }
            </button>
            <button type="button" class="attachment-remove" title="Remove attachment" aria-label=${attachment.kind === "image" ? `Remove ${attachment.reference} image ${attachment.name}` : `Remove ${attachment.name}`} @click=${() => {
              this.removeAttachment(attachment.id);
            }}>${renderBuiltinTabIcon("x")}</button>
          </span>
        `,
        )}
        ${open ? html`<div class="attachment-menu" role="group" aria-label="Attachment delivery">${this.renderDeliverySelect(promptAttachmentsCanUseInlineDelivery(this.attachments), this.effectiveAttachmentDelivery())}</div>` : null}
        ${this.attachmentError !== undefined ? html`<div class="attachment-error" role="alert" title=${this.attachmentError}>!</div>` : null}
      </div>
    `;
  }

  private renderAttachmentPreview(attachment: PendingAttachment) {
    if (attachment.kind === "image" && isInlinePromptAttachment(attachment)) {
      return html`<img src=${`data:${attachment.mimeType};base64,${attachment.data}`} alt=${`${attachment.reference} image ${attachment.name}`} /><span class="attachment-image-reference">${attachment.reference}</span>`;
    }
    return html`
      <div class="attachment-file-preview" aria-hidden="true">${fileExtensionLabel(attachment.name)}</div>
      <span class="attachment-file-name">${attachment.name}</span>
    `;
  }

  private changeDelivery(event: Event) {
    if (!(event.target instanceof HTMLSelectElement)) return;
    const requested = event.target.value === "folder" ? "folder" : "inline";
    if (requested === "inline" && !promptAttachmentsCanUseInlineDelivery(this.attachments)) {
      event.target.value = "folder";
      return;
    }
    this.attachmentDelivery = requested;
    saveAttachmentDelivery(this.attachmentDelivery);
  }

  private removeAttachment(id: string) {
    const removed = this.attachments.find((attachment) => attachment.id === id);
    this.attachments = this.attachments.filter((attachment) => attachment.id !== id);
    if (removed?.kind === "image") this.removeImageReferenceTokens(removed.reference);
    this.saveCurrentStaging();
  }

  private async handlePaste(event: ClipboardEvent) {
    if (!chatSupports(this.status, "attachments")) return;
    const files = filesFromDataTransfer(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    await this.addAttachmentFiles(files, this.editor?.state.selection.main.head ?? this.draft.length);
  }

  private handleDragOver(event: DragEvent) {
    if (event.dataTransfer === null) return;
    if (dataTransferHasFiles(event.dataTransfer)) event.preventDefault();
  }

  private async handleDrop(event: DragEvent) {
    if (!chatSupports(this.status, "attachments")) return;
    const files = filesFromDataTransfer(event.dataTransfer);
    if (files.length === 0) return;
    event.preventDefault();
    const position = this.editor?.posAtCoords({ x: event.clientX, y: event.clientY }) ?? this.editor?.state.selection.main.head ?? this.draft.length;
    await this.addAttachmentFiles(files, position);
  }

  private handleAttachClick(): void {
    if (this.busy) return;
    if (createAttachSourceMenuMedia()?.matches === true) {
      this.attachSourceOpen = !this.attachSourceOpen;
      return;
    }
    this.attachmentInput?.click();
  }

  private openAttachmentPicker(input: HTMLInputElement | undefined): void {
    if (this.busy) return;
    this.attachPopup.close();
    this.attachButton?.focus();
    input?.click();
  }

  private async handleFileInput(event: Event) {
    if (!(event.target instanceof HTMLInputElement) || event.target.files === null) return;
    const files = Array.from(event.target.files);
    event.target.value = "";
    await this.addAttachmentFiles(files, this.editor?.state.selection.main.head ?? this.draft.length);
  }

  private async addAttachmentFiles(files: File[], position: number) {
    if (this.pendingImageReferences.length === 0) this.attachmentError = undefined;
    const sourceKey = draftStorageKey(this.machineId, this.sessionId);
    const generation = this.draftGeneration;
    const draftAtInvocation = this.draft;
    const reserved = files.map((file) => ({
      file,
      id: `attachment-${String(++this.attachmentSeq)}`,
      ...(isSupportedImageFile(file) ? { reference: `[PIC_${String(this.nextImageReference++)}]` } : {}),
    }));
    const references = reserved.flatMap((entry) => (entry.reference === undefined ? [] : [entry.reference]));
    this.pendingImageReferences = [...this.pendingImageReferences, ...references];
    this.saveCurrentStaging();
    const capturedPromise = Promise.all(reserved.map(async (entry) => ({ entry, result: await capturePromptAttachments([entry.file], readFileAsBase64) })));
    // Known leading commands/templates/skills must stay byte-compatible for Pi
    // expansion. Unknown slash-leading prose (for example /Users/...) still gets
    // a visible token; all images retain their internal reference and preview.
    const suppressTokens = isLeadingKnownCommandDraft(draftAtInvocation, this.knownCommandNames);
    if (generation !== this.draftGeneration) {
      await capturedPromise;
      return;
    }
    const insertionPosition = position === draftAtInvocation.length ? this.draft.length : position;
    if (references.length > 0 && !suppressTokens) this.insertImageReferenceTokens(references, insertionPosition);

    const captured = await capturedPromise;
    const additions: PendingAttachment[] = [];
    let failed = false;
    for (const { entry, result } of captured) {
      const attachment = result.attachments[0];
      if (attachment === undefined) {
        failed = true;
        continue;
      }
      if (attachment.kind === "image" && entry.reference !== undefined) additions.push({ ...attachment, id: entry.id, reference: entry.reference });
      else if (attachment.kind === "file") additions.push({ ...attachment, id: entry.id });
    }
    const failedReferences = reserved.flatMap((entry) =>
      additions.some((attachment) => attachment.id === entry.id) || entry.reference === undefined ? [] : [entry.reference],
    );
    const targetKey = sourceKey === undefined ? undefined : resolveStagedAttachmentKey(sourceKey);
    if (targetKey !== undefined && targetKey !== draftStorageKey(this.machineId, this.sessionId)) {
      const staged = loadStagedAttachmentDraft(targetKey);
      if (staged.generation !== generation) return;
      const attachments = [...staged.attachments, ...additions].sort((a, b) => attachmentIdSequence(a.id) - attachmentIdSequence(b.id));
      const pendingImageReferences = staged.pendingImageReferences.filter((reference) => !references.includes(reference));
      saveStagedAttachments(targetKey, { ...staged, attachments, pendingImageReferences });
      if (failedReferences.length > 0)
        saveDraft(targetKey, removeUnquotedImageReferenceTokens(loadDraft(targetKey, this.draftStorage), failedReferences), this.draftStorage);
      return;
    }
    if (generation !== this.draftGeneration) return;
    this.pendingImageReferences = this.pendingImageReferences.filter((reference) => !references.includes(reference));
    if (additions.length > 0) this.attachments = [...this.attachments, ...additions].sort((a, b) => attachmentIdSequence(a.id) - attachmentIdSequence(b.id));
    for (const reference of failedReferences) this.removeImageReferenceTokens(reference);
    if (failed) this.attachmentError = READ_FAILURE_MESSAGE;
    else if (this.attachmentError === "Wait for image attachments to finish loading.") this.attachmentError = undefined;
    this.saveCurrentStaging();
  }

  private insertImageReferenceTokens(references: readonly string[], position: number): void {
    const insertion = imageReferenceInsertion(this.draft, position, references);
    this.dispatchDraftChange(position, position, insertion);
  }

  private removeImageReferenceTokens(reference: string): void {
    const text = removeUnquotedImageReferenceTokens(this.draft, [reference]);
    if (text === this.draft) return;
    const editor = this.editor;
    if (editor !== undefined) {
      editor.dispatch({
        changes: { from: 0, to: this.draft.length, insert: text },
        selection: EditorSelection.cursor(Math.min(editor.state.selection.main.head, text.length)),
      });
      return;
    }
    this.updateDraft(text);
  }

  private dispatchDraftChange(from: number, to: number, insert: string): void {
    const editor = this.editor;
    if (editor !== undefined) {
      editor.dispatch({ changes: { from, to, insert }, selection: EditorSelection.cursor(from + insert.length) });
      return;
    }
    this.updateDraft(`${this.draft.slice(0, from)}${insert}${this.draft.slice(to)}`);
  }

  private stagedAttachmentDraft() {
    return {
      attachments: this.attachments,
      nextImageReference: this.nextImageReference,
      pendingImageReferences: this.pendingImageReferences,
      generation: this.draftGeneration,
    };
  }

  private saveCurrentStaging(): void {
    const key = draftStorageKey(this.machineId, this.sessionId);
    if (key !== undefined) saveStagedAttachments(key, this.stagedAttachmentDraft());
  }

  private currentAttachments(): PromptAttachment[] {
    return this.attachments.map((attachment) => pendingToPromptAttachment(attachment));
  }

  private effectiveAttachmentDelivery(): PromptAttachmentDelivery {
    return effectivePromptAttachmentDelivery(this.attachmentDelivery, this.attachments);
  }

  private createEditor() {
    if (!this.editorHost || this.editor !== undefined) return;
    this.editor = new EditorView({
      parent: this.editorHost,
      state: EditorState.create({
        doc: this.draft,
        // At the end, so focusing a restored draft and pressing Enter sends rather than acting on a quote at its start.
        selection: EditorSelection.cursor(this.draft.length),
        extensions: [
          history(),
          // Formatted like the Files editor's Markdown, without its live preview: that would hide the brackets of
          // `[PIC_n]` placeholders and the raw source of an expanded reply quote, both of which parse as links.
          markdownWithCodeLanguages(),
          indentOnInput(),
          indentUnit.of("  "),
          filesHighlighting,
          EditorView.lineWrapping,
          drawSelection(),
          EditorView.contentAttributes.of((view) => inputAssistanceContentAttributes(view.state.sliceDoc(0, view.state.selection.main.head))),
          EditorView.domEventHandlers({
            keyup: (event) => this.handleEditorKeyUp(event),
            blur: () => this.resetEditorModifierState(),
          }),
          this.placeholderCompartment.of(this.placeholder()),
          promptArgumentHintExtension,
          replyQuoteFolding,
          trailingIconSpace,
          // Dense: scrolling the caret into view also clears the icons over the bottom edge, and brings up the trailing space's own line.
          EditorView.scrollMargins.of(() => (this.dense ? { bottom: this.trailingIconsHeight } : null)),
          this.editableCompartment.of(EditorView.editable.of(!this.disabled)),
          this.readOnlyCompartment.of(EditorState.readOnly.of(this.disabled)),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) this.updateDraft(update.state.doc.toString());
            else if (update.selectionSet) void this.refreshCompletions();
          }),
          // Above the Markdown language's own Prec.high keymap, so Enter on a list line sends or accepts a completion; after
          // replyQuoteFolding, so Enter at a collapsed quote's edge still expands it.
          Prec.highest(
            keymap.of([
              { any: (view, event) => this.handleEditorKeyDown(event, view) },
              { key: "ArrowDown", run: () => this.moveCompletion(1) },
              { key: "ArrowUp", run: () => this.moveCompletion(-1) },
              { key: "Escape", run: () => this.closeCompletions() },
              { key: "Tab", run: (view) => this.handleEditorTab(view) },
              { key: "Shift-Tab", run: (view) => indentWithTab.shift?.(view) ?? false },
              { key: "Backspace", run: (view) => deleteMarkupBackward(view) },
              ...historyKeymap,
              ...defaultKeymap,
            ]),
          ),
        ],
      }),
    });
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(() => {
        this.reconcileEditorHeight();
      });
      observer.observe(this.editor.dom);
      if (this.footer instanceof Element) observer.observe(this.footer);
      this.editorHeightObserver = observer;
    }
    this.reconcileEditorHeight();
  }

  /** Dense: publish the icon cluster's width (first icon to row end) so the input can run under it and reserve it on its last line. */
  private observeTrailingIcons(): void {
    this.trailingIconsObserver?.disconnect();
    const row = this.renderRoot.querySelector<HTMLElement>(".input-row");
    if (row === null) return;
    const icons = [...row.querySelectorAll<HTMLElement>(":scope > .editor-wrap ~ *")];
    if (!this.dense || icons.length === 0) {
      row.style.removeProperty("--dense-trailing-width");
      this.trailingIconsHeight = 0;
      return;
    }
    const measure = (): void => {
      const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
      const first = icons[0]?.getBoundingClientRect().left ?? 0;
      const last = icons.at(-1)?.getBoundingClientRect().right ?? first;
      this.trailingIconsHeight = Math.max(...icons.map((icon) => icon.getBoundingClientRect().height));
      // Rects are screen pixels; the custom property is a CSS length the interface scale (root zoom) multiplies again.
      row.style.setProperty("--dense-trailing-width", `${String(Math.ceil((last - first) / cssZoom(row) + gap))}px`);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    this.trailingIconsObserver = new ResizeObserver(measure);
    for (const icon of icons) this.trailingIconsObserver.observe(icon);
  }

  private placeholder() {
    const text = this.dense ? "Message…" : "Message pi… / for commands and skills";
    return [placeholder(() => createPromptPlaceholder(text)), EditorView.contentAttributes.of({ "aria-placeholder": text })];
  }

  private interfaceScale(): number {
    if (typeof document === "undefined") return 1;
    const scale = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue(INTERFACE_SCALE_CSS_PROPERTY));
    return Number.isFinite(scale) && scale > 0 ? scale : 1;
  }

  private nonEditorChromeHeight(): number {
    const footerHeight = this.footer?.offsetHeight ?? 0;
    const editorHeight = this.editor?.dom.offsetHeight ?? 0;
    return Math.max(0, footerHeight - editorHeight);
  }

  private maximumEditorHeight(): number {
    const viewportHeight = typeof window === "undefined" ? PROMPT_EDITOR_MAX_HEIGHT * 2 : (window.visualViewport?.height ?? window.innerHeight);
    return promptEditorMaximumHeight(viewportHeight, this.interfaceScale(), this.nonEditorChromeHeight());
  }

  private reconcileEditorHeight(): void {
    if (this.manualEditorHeight !== undefined)
      this.manualEditorHeight = clampNumber(this.manualEditorHeight, PROMPT_EDITOR_MIN_HEIGHT, this.maximumEditorHeight());
    this.applyEditorHeight();
  }

  private currentEditorHeight(maximumHeight = this.maximumEditorHeight()): number {
    return clampNumber(this.manualEditorHeight ?? this.editor?.dom.offsetHeight ?? PROMPT_EDITOR_MIN_HEIGHT, PROMPT_EDITOR_MIN_HEIGHT, maximumHeight);
  }

  private applyEditorHeight(): void {
    const maximumHeight = this.maximumEditorHeight();
    const currentHeight = this.currentEditorHeight(maximumHeight);
    const manual = this.manualEditorHeight;
    this.editorHost?.style.setProperty("--prompt-editor-maximum-height", `${String(maximumHeight)}px`);
    this.editorHost?.classList.toggle("markdown-editor-manual-height", manual !== undefined);
    if (manual === undefined) this.editorHost?.style.removeProperty("--prompt-editor-manual-height");
    else this.editorHost?.style.setProperty("--prompt-editor-manual-height", `${String(manual)}px`);
    this.editorResizeHandle?.setAttribute("aria-valuemax", String(Math.round(maximumHeight)));
    this.editorResizeHandle?.setAttribute("aria-valuenow", String(Math.round(currentHeight)));
    this.editorResizeHandle?.setAttribute(
      "aria-valuetext",
      `${String(Math.round(currentHeight))} pixels, ${manual === undefined ? "automatic" : "manual"} height`,
    );
  }

  private setManualEditorHeight(height: number): void {
    this.manualEditorHeight = clampNumber(height, PROMPT_EDITOR_MIN_HEIGHT, this.maximumEditorHeight());
    this.applyEditorHeight();
  }

  private resetEditorHeight(): void {
    if (this.manualEditorHeight === undefined) return;
    this.manualEditorHeight = undefined;
    this.applyEditorHeight();
  }

  private startEditorResize(event: PointerEvent): void {
    if (event.button !== 0) return;
    const handle = event.currentTarget;
    if (!(handle instanceof HTMLElement)) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    const restoreEditorFocus = event.pointerType !== "touch" && (this.editor?.hasFocus ?? false);
    if (event.pointerType !== "touch") handle.focus({ preventScroll: true });
    this.resizePointer = {
      id: event.pointerId,
      startY: event.clientY,
      startHeight: this.currentEditorHeight(),
      scale: this.interfaceScale(),
      restoreEditorFocus,
    };
  }

  private moveEditorResize(event: PointerEvent): void {
    const resize = this.resizePointer;
    if (resize?.id !== event.pointerId) return;
    event.preventDefault();
    if (Math.abs(event.clientY - resize.startY) > 8) this.lastTouchTapAt = undefined;
    this.setManualEditorHeight(promptEditorDragHeight(resize.startHeight, resize.startY, event.clientY, resize.scale, this.maximumEditorHeight()));
  }

  private finishEditorResize(event: PointerEvent): void {
    const resize = this.resizePointer;
    if (resize?.id !== event.pointerId) return;
    releasePointerCapture(event.currentTarget, event.pointerId);
    this.resizePointer = undefined;
    if (resize.restoreEditorFocus) this.editor?.focus();
    if (event.pointerType !== "touch") return;
    if (Math.abs(event.clientY - resize.startY) > 8) {
      this.lastTouchTapAt = undefined;
      return;
    }
    const now = event.timeStamp;
    if (this.lastTouchTapAt !== undefined && now - this.lastTouchTapAt <= 300) {
      this.lastTouchTapAt = undefined;
      this.resetEditorHeight();
      return;
    }
    this.lastTouchTapAt = now;
  }

  private cancelEditorResize(event: PointerEvent): void {
    const resize = this.resizePointer;
    if (resize?.id !== event.pointerId) return;
    releasePointerCapture(event.currentTarget, event.pointerId);
    this.resizePointer = undefined;
    if (resize.restoreEditorFocus) this.editor?.focus();
    if (event.pointerType === "touch") this.lastTouchTapAt = undefined;
  }

  private handleEditorResizeKey(event: KeyboardEvent): void {
    if (!EDITOR_RESIZE_KEYS.has(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Enter") {
      this.resetEditorHeight();
      return;
    }
    const maximumHeight = this.maximumEditorHeight();
    let height: number;
    if (event.key === "ArrowUp") height = this.currentEditorHeight(maximumHeight) + (event.shiftKey ? 72 : 24);
    else if (event.key === "ArrowDown") height = this.currentEditorHeight(maximumHeight) - (event.shiftKey ? 72 : 24);
    else if (event.key === "Home") height = PROMPT_EDITOR_MIN_HEIGHT;
    else height = maximumHeight;
    this.setManualEditorHeight(height);
  }

  private syncEditorDoc() {
    const editor = this.editor;
    if (!editor) return;
    const current = editor.state.doc.toString();
    if (current === this.draft) return;
    editor.dispatch({
      changes: { from: 0, to: current.length, insert: this.draft },
      selection: EditorSelection.cursor(this.draft.length),
    });
  }

  private updateEditorDisabledState() {
    this.editor?.dispatch({
      effects: [
        this.editableCompartment.reconfigure(EditorView.editable.of(!this.disabled)),
        this.readOnlyCompartment.reconfigure(EditorState.readOnly.of(this.disabled)),
      ],
    });
  }

  private updateDraft(value: string) {
    this.draft = value;
    const key = draftStorageKey(this.machineId, this.sessionId);
    if (key !== undefined) saveDraft(key, this.draft, this.draftStorage);
    const nextInputMode = inputModeForDraft(this.draft);
    if (!inputModesEqual(nextInputMode, this.currentInputMode)) this.currentInputMode = nextInputMode;
    void this.refreshCompletions();
  }

  private async refreshCompletions() {
    const trigger = this.currentTrigger();
    const triggerKey = completionTriggerKey(trigger);
    const version = ++this.requestVersion;
    this.completions = [];
    this.selectedIndex = 0;
    this.completionNavigated = false;
    if (trigger === undefined) {
      this.setCompletions(version, triggerKey, []);
      return;
    }
    if (this.sessionId !== undefined && this.sessionId !== "" && this.cwd !== undefined && this.cwd !== "") {
      const commands = await this.commandCatalog();
      if (version !== this.requestVersion) return;
      this.knownCommandNames = new Set(commands.map((command) => command.name));
      // Past the start only skills apply; a bare `/name` matches and shows the skill name.
      const bareSkill = trigger.from !== 0 && !trigger.query.startsWith("skill:");
      const query = trigger.query.toLowerCase();
      this.setCompletions(
        version,
        triggerKey,
        commands
          .filter((command) =>
            trigger.from === 0
              ? command.name.toLowerCase().includes(query)
              : command.source === "skill" && (bareSkill ? command.name.slice(6) : command.name).toLowerCase().includes(query),
          )
          .map((command) => ({
            kind: "command",
            replaceFrom: trigger.from,
            replaceTo: trigger.to,
            insertText: `/${command.name}`,
            ...(bareSkill ? { label: command.name.slice(6) } : {}),
            detail: command.source,
            ...(command.description === undefined ? {} : { description: command.description }),
            ...(command.argumentHint === undefined ? {} : { argumentHint: command.argumentHint }),
          })),
      );
      return;
    }
    this.setCompletions(version, triggerKey, []);
  }

  private setCompletions(version: number, trigger: string | undefined, completions: CompletionItem[]): void {
    if (version !== this.requestVersion) return;
    this.completionResultVersion = version;
    this.completionResultTrigger = trigger;
    this.completions = completions;
  }

  private commandCatalog(): Promise<SlashCommand[]> {
    if (this.commandCatalogRequest !== undefined) return this.commandCatalogRequest;
    if (this.sessionId === undefined || this.sessionId === "" || this.cwd === undefined || this.cwd === "") return Promise.resolve([]);
    this.commandCatalogRequest = api.commands({ id: this.sessionId, cwd: this.cwd }, this.machineId).catch(emptySlashCommands);
    return this.commandCatalogRequest;
  }

  private currentTrigger(): PromptCompletionTrigger | undefined {
    return detectPromptCompletionTrigger(this.draft, this.editor?.state.selection.main.head ?? this.draft.length, this.knownCommandNames);
  }

  private moveCompletion(delta: number): boolean {
    const completions = this.currentCompletions();
    if (!completions.length) return false;
    this.selectedIndex = (this.selectedIndex + delta + completions.length) % completions.length;
    this.completionNavigated = true;
    return true;
  }

  private closeCompletions(): boolean {
    const wasOpen = this.currentCompletions().length > 0;
    this.requestVersion += 1;
    this.completions = [];
    return wasOpen;
  }

  /** The capture-phase app dispatcher must leave composer-owned keys to the focused control. */
  ownsKeyboardEvent(event: KeyboardEvent): boolean {
    if (EDITOR_RESIZE_KEYS.has(event.key) && this.editorResizeHandle !== undefined && event.composedPath().includes(this.editorResizeHandle)) return true;
    if (this.editor === undefined || !event.composedPath().includes(this.editor.contentDOM)) return false;
    // Keep Enter/newline handling and IME composition inside the editor, too.
    return (
      event.isComposing
      || this.editor.composing
      || (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey)
      || (isPrimaryModifierEnter(event) && composerKeyboardSubmissionEnabled(this.shortcuts, this.mobilePromptEnterMedia))
      || this.matchesSendShortcut(event)
    );
  }

  private matchesSendShortcut(event: KeyboardEvent): boolean {
    const shiftKey =
      event.key === "Enter" ? shouldUsePromptEnterShiftShortcut(event.shiftKey, this.explicitShiftKeyActive, this.mobilePromptEnterMedia) : event.shiftKey;
    return matchesComposerSend(
      { key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey, altKey: event.altKey, shiftKey, isComposing: event.isComposing, target: event.target },
      composerSendShortcut(this.shortcuts, this.mobilePromptEnterMedia),
    );
  }

  private handleEditorKeyDown(event: KeyboardEvent, view: EditorView): boolean {
    if (event.key === "Shift") {
      this.explicitShiftKeyActive = true;
      return false;
    }
    if (!event.shiftKey) this.explicitShiftKeyActive = false;
    if (event.defaultPrevented || event.isComposing || view.composing) return false;
    const primaryModifierEnter = isPrimaryModifierEnter(event);
    const send = this.matchesSendShortcut(event);
    const plainEnter =
      event.key === "Enter"
      && !event.ctrlKey
      && !event.metaKey
      && !event.altKey
      && !shouldUsePromptEnterShiftShortcut(event.shiftKey, this.explicitShiftKeyActive, this.mobilePromptEnterMedia);
    const completion = this.selectedCompletion();
    // A bare mid-prompt `/` is usually prose; Enter accepts only after typing or arrowing.
    const trigger = completion === undefined ? undefined : this.currentTrigger();
    const bareInlineSlash = trigger?.kind === "command" && trigger.from !== 0 && trigger.query === "" && !this.completionNavigated;
    if (plainEnter && completion !== undefined && !bareInlineSlash) {
      this.pick(completion);
      return true;
    }
    if (primaryModifierEnter && composerKeyboardSubmissionEnabled(this.shortcuts, this.mobilePromptEnterMedia)) {
      this.send(this.defaultSendBehavior(true));
      return true;
    }
    if (send) {
      this.send(this.defaultSendBehavior());
      return true;
    }
    if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      return insertNewlineContinueMarkup(view) || insertNewlineAndIndent(view);
    }
    return false;
  }

  private handleEditorKeyUp(event: KeyboardEvent): boolean {
    if (event.key === "Shift") this.explicitShiftKeyActive = false;
    return false;
  }

  private resetEditorModifierState(): boolean {
    this.explicitShiftKeyActive = false;
    return false;
  }

  private handleEditorTab(view: EditorView): boolean {
    const completion = this.selectedCompletion();
    if (completion !== undefined) {
      this.pick(completion);
      return true;
    }
    return indentWithTab.run?.(view) ?? false;
  }

  private selectedCompletion(): CompletionItem | undefined {
    return this.currentCompletions()[this.selectedIndex];
  }

  private currentCompletions(): CompletionItem[] {
    return this.completionsAreCurrent() ? this.completions : [];
  }

  private completionsAreCurrent(): boolean {
    return this.completionResultVersion === this.requestVersion && this.completionResultTrigger === completionTriggerKey(this.currentTrigger());
  }

  private pick(item: CompletionItem) {
    const editor = this.editor;
    if (!editor || !this.completionsAreCurrent() || !this.completions.includes(item)) return;
    const suffix =
      /\s/.test(this.draft[item.replaceTo] ?? "") || (item.insertText.startsWith("/skill:") && /[,.!?;:]/.test(this.draft[item.replaceTo] ?? "")) ? "" : " ";
    const cursor = item.replaceFrom + item.insertText.length + suffix.length;
    editor.dispatch({
      changes: { from: item.replaceFrom, to: item.replaceTo, insert: `${item.insertText}${suffix}` },
      selection: EditorSelection.cursor(cursor),
      scrollIntoView: true,
      ...(item.argumentHint === undefined || item.argumentHint === "" ? {} : { effects: setPromptArgumentHint.of({ pos: cursor, text: item.argumentHint }) }),
    });
    this.completions = [];
  }

  /** Enter follows the configured streaming default; the primary modifier sends the other way while the agent runs. */
  private defaultSendBehavior(primaryModifier = false): "steer" | "followUp" | undefined {
    const behavior = promptStreamingBehaviorForEnter(this.canSteer, this.isCompacting, primaryModifier);
    if (behavior === undefined || this.defaultStreamingBehavior === "steer" || this.isCompacting) return behavior;
    return behavior === "steer" ? "followUp" : "steer";
  }

  private send(streamingBehavior?: "steer" | "followUp") {
    if (this.busy) return;
    if (this.promptChips.length === 0 && this.currentInputMode.kind === "shell" && !chatSupports(this.status, "shell")) return;
    if (this.pendingImageReferences.length > 0) {
      this.attachmentError = "Wait for image attachments to finish loading.";
      return;
    }
    const text = sanitizeDraftImageReferences(this.draft, this.attachments).trim();
    const pending = this.attachments;
    const chips = this.promptChips;
    if (text === "" && pending.length === 0 && chips.length === 0) return;
    const behavior = this.canSteer || this.isCompacting ? streamingBehavior : undefined;
    const attachments = pending.length > 0 ? this.currentAttachments() : undefined;
    const delivery = this.effectiveAttachmentDelivery();
    // Folder delivery sends the displayed workspace-effective folder explicitly
    // (the uploads pattern): the save lands exactly where the label pointed,
    // independent of how the session cwd would resolve its own project config.
    const folder = attachments !== undefined && delivery === "folder" ? this.attachmentsFolder : undefined;
    if (chips.length > 0) {
      void this.sendWithChips(text, behavior, attachments, attachments === undefined ? undefined : delivery, folder, chips);
      return;
    }
    const snapshot = this.composerSnapshot();
    this.resetComposer();
    const resetGeneration = this.draftGeneration;
    void this.deliverComposer(snapshot, resetGeneration, text, behavior, attachments, attachments === undefined ? undefined : delivery, folder);
  }

  private composerSnapshot() {
    return {
      key: draftStorageKey(this.machineId, this.sessionId),
      draft: this.draft,
      attachments: this.attachments,
      nextImageReference: this.nextImageReference,
      pendingImageReferences: this.pendingImageReferences,
      generation: this.draftGeneration,
      cursor: this.editor?.state.selection.main.head ?? this.draft.length,
    };
  }

  private async deliverComposer(
    snapshot: ReturnType<PromptEditor["composerSnapshot"]>,
    resetGeneration: number,
    text: string,
    behavior: "steer" | "followUp" | undefined,
    attachments: PromptAttachment[] | undefined,
    delivery: PromptAttachmentDelivery | undefined,
    folder: string | undefined,
  ): Promise<void> {
    const key = snapshot.key;
    if (key !== undefined) unacknowledgedSends.set(key, (unacknowledgedSends.get(key) ?? 0) + 1);
    try {
      try {
        const delivered = await this.onSend?.(text, behavior, attachments, delivery, folder);
        if (delivered !== false) return;
      } catch {
        // The controller owns the visible request error; the composer owns retry state.
      }
      this.restoreComposer(snapshot, resetGeneration);
    } finally {
      if (key !== undefined) {
        const count = (unacknowledgedSends.get(key) ?? 1) - 1;
        if (count > 0) unacknowledgedSends.set(key, count);
        else unacknowledgedSends.delete(key);
      }
    }
  }

  private restoreComposer(snapshot: ReturnType<PromptEditor["composerSnapshot"]>, resetGeneration: number): void {
    const key = snapshot.key === undefined ? undefined : resolveStagedAttachmentKey(snapshot.key);
    if (key !== undefined) {
      saveDraft(key, snapshot.draft, this.draftStorage);
      saveStagedAttachments(key, {
        attachments: snapshot.attachments,
        nextImageReference: snapshot.nextImageReference,
        pendingImageReferences: snapshot.pendingImageReferences,
        generation: snapshot.generation,
      });
    }
    if (key !== draftStorageKey(this.machineId, this.sessionId) || this.draftGeneration !== resetGeneration) return;
    this.draft = snapshot.draft;
    this.attachments = snapshot.attachments;
    this.nextImageReference = snapshot.nextImageReference;
    this.pendingImageReferences = snapshot.pendingImageReferences;
    this.draftGeneration = snapshot.generation;
    this.currentInputMode = inputModeForDraft(snapshot.draft);
    this.attachmentError = "Attachment delivery failed. Draft restored for retry.";
    const editor = this.editor;
    if (editor !== undefined) {
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: snapshot.draft },
        selection: EditorSelection.cursor(Math.min(snapshot.cursor, snapshot.draft.length)),
      });
    }
  }

  private composerKey(): string {
    return machineSessionKey(this.machineId, this.sessionId ?? "");
  }

  private async sendWithChips(
    text: string,
    behavior: "steer" | "followUp" | undefined,
    attachments: PromptAttachment[] | undefined,
    delivery: PromptAttachmentDelivery | undefined,
    folder: string | undefined,
    chips: readonly StagedPromptChip[],
  ): Promise<void> {
    const key = this.composerKey();
    const draft = this.draft;
    const pending = this.attachments;
    this.chipSendingKey = key;
    this.chipError = undefined;
    try {
      const accepted = await this.onSend?.(text, behavior, attachments, delivery, folder, chips);
      if (key !== this.composerKey() || !this.isConnected) return;
      if (accepted === true) {
        // Do not erase edits made during delivery, or the next conversation.
        if (draft === this.draft && pending === this.attachments) this.resetComposer();
      } else {
        this.chipError = "Message not submitted. Context kept for retry.";
      }
    } catch (error) {
      if (key === this.composerKey()) this.chipError = `Message not submitted: ${String(error)}`;
    } finally {
      if (this.chipSendingKey === key) this.chipSendingKey = undefined;
    }
  }

  private resetComposer() {
    this.draft = "";
    this.currentInputMode = { kind: "normal" };
    this.requestVersion += 1;
    const key = draftStorageKey(this.machineId, this.sessionId);
    this.draftGeneration += 1;
    if (key !== undefined) {
      clearDraft(key, this.draftStorage);
      clearStagedAttachments(key);
    }
    this.completions = [];
    this.attachments = [];
    this.nextImageReference = 1;
    this.pendingImageReferences = [];
    if (key !== undefined) saveStagedAttachments(key, this.stagedAttachmentDraft());
    this.attachmentError = undefined;
    // `draft` is not reactive, so the cleared text will not flow to CodeMirror
    // via `updated()`; push it to the editor document explicitly.
    this.syncEditorDoc();
  }

  static override styles = promptEditorStyles;
}

// Compare only status fields rendered by PromptEditor so unrelated streaming
// churn does not disturb the editor DOM or an in-progress touch gesture.
function sessionStatusRenderEqual(a: SessionStatus | undefined, b: SessionStatus | undefined, showUsage: boolean, showsActivity: boolean): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (
    a.model?.id !== b.model?.id
    || a.model?.provider !== b.model?.provider
    || a.thinkingLevel !== b.thinkingLevel
    || a.extensionStatuses?.[WORKING_MODE_STATUS_KEY] !== b.extensionStatuses?.[WORKING_MODE_STATUS_KEY]
    || a.capabilities?.join() !== b.capabilities?.join()
    || (showsActivity && activitySummary(a).label !== activitySummary(b).label)
  )
    return false;
  return (
    !showUsage
    || (a.tokens.input === b.tokens.input
      && a.tokens.output === b.tokens.output
      && a.contextUsage?.tokens === b.contextUsage?.tokens
      && a.contextUsage?.contextWindow === b.contextUsage?.contextWindow
      && a.contextUsage?.percent === b.contextUsage?.percent
      && a.cost === b.cost
      && a.pendingMessageCount === b.pendingMessageCount)
  );
}

function completionTriggerKey(trigger: PromptCompletionTrigger | undefined): string | undefined {
  return trigger === undefined ? undefined : JSON.stringify(trigger);
}

function isPrimaryModifierEnter(event: KeyboardEvent): boolean {
  return event.key === "Enter" && !event.altKey && !event.shiftKey && (event.ctrlKey || event.metaKey);
}

function draftStorageKey(machineId: unknown, sessionId: unknown): string | undefined {
  if (typeof machineId !== "string" || machineId === "") return undefined;
  if (typeof sessionId !== "string" || sessionId === "") return undefined;
  return resolveStagedAttachmentKey(machineSessionKey(machineId, sessionId));
}

function emptySlashCommands(): SlashCommand[] {
  return [];
}

export function sanitizeDraftImageReferences(
  text: string,
  attachments: readonly { kind: string; reference?: string }[],
  pendingReferences: readonly string[] = [],
): string {
  const references = new Set([...pendingReferences, ...attachments.flatMap((attachment) => (attachment.kind === "image" ? [attachment.reference] : []))]);
  const dangling = Array.from(text.matchAll(/\[PIC_[1-9]\d*\]/g), (match) => match[0]).filter((reference) => !references.has(reference));
  return removeUnquotedImageReferenceTokens(text, dangling);
}

/** Quoted messages keep their own `[PIC_n]` text; only the composer's placeholders are attachment tokens. */
function removeUnquotedImageReferenceTokens(text: string, references: readonly string[]): string {
  return editOutsideReplyQuotes(text, (outside) => removeImageReferenceTokensFromText(outside, references));
}

export function isLeadingKnownCommandDraft(draft: string, knownCommandNames: ReadonlySet<string>): boolean {
  const name = leadingSlashCommandName(draft);
  return name !== undefined && knownCommandNames.has(name);
}

function leadingSlashCommandName(draft: string): string | undefined {
  const match = /^\/([^\s]+)(?:\s|$)/.exec(draft);
  if (match?.[1] === undefined || inputModeForDraft(match[0].trim()).kind !== "command") return undefined;
  return match[1];
}

export function imageReferenceInsertion(text: string, position: number, references: readonly string[]): string {
  if (references.length === 0) return "";
  const prefix = position > 0 && !/\s/.test(text[position - 1] ?? "") ? " " : "";
  const suffix = position >= text.length || !/\s/.test(text[position] ?? "") ? " " : "";
  return `${prefix}${references.join(" ")}${suffix}`;
}

function isSupportedImageFile(file: File): boolean {
  return isSupportedImageMimeType(file.type);
}

function releasePointerCapture(target: EventTarget | null, pointerId: number): void {
  if (!(target instanceof HTMLElement)) return;
  if (!target.hasPointerCapture(pointerId)) return;
  target.releasePointerCapture(pointerId);
}

function clampNumber(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function attachmentIdSequence(id: string): number {
  const sequence = Number(id.slice(id.lastIndexOf("-") + 1));
  return Number.isFinite(sequence) ? sequence : 0;
}

function pendingToPromptAttachment(attachment: PendingAttachment): PromptAttachment {
  if (attachment.kind === "image") {
    return { kind: "image", reference: attachment.reference, mimeType: attachment.mimeType, data: attachment.data, name: attachment.name };
  }
  return { kind: "file", mimeType: attachment.mimeType, data: attachment.data, name: attachment.name };
}

export function attachmentFolderDeliveryLabel(folder: string): string {
  return `Save to ${folder}`;
}

function fileExtensionLabel(name: string): string {
  const trimmed = name.trim();
  const dotIndex = trimmed.lastIndexOf(".");
  if (dotIndex >= 0 && dotIndex < trimmed.length - 1) return trimmed.slice(dotIndex + 1, dotIndex + 5).toUpperCase();
  return "FILE";
}

const proseInputAssistanceAttributes: Record<string, string> = {
  spellcheck: "true",
  autocorrect: "on",
  autocapitalize: "sentences",
  writingsuggestions: "true",
  dir: "auto",
};

const codeLikeInputAssistanceAttributes: Record<string, string> = {
  spellcheck: "false",
  autocorrect: "off",
  autocapitalize: "off",
  writingsuggestions: "false",
  dir: "auto",
};

function inputAssistanceContentAttributes(draftBeforeCursor: string): Record<string, string> {
  // CodeMirror is optimized for code and disables these by default, but the chat prompt is usually prose.
  return inputModeForDraft(draftBeforeCursor).kind === "normal" ? proseInputAssistanceAttributes : codeLikeInputAssistanceAttributes;
}
