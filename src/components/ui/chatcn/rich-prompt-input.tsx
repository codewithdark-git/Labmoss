"use client"

import {
  type Editor,
  EditorContent,
  Extension,
  type JSONContent,
  Node,
  type NodeViewProps,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type UseEditorOptions,
  useEditor,
} from "@tiptap/react"
import * as React from "react"
import { InlineChip } from "@/components/ui/chatcn/inline-chip"
import { MentionMenu, type MentionMenuHandle } from "@/components/ui/chatcn/mention-menu"
import {
  PromptInput,
  type PromptInputProps,
  type PromptInputVariant,
  usePromptInput,
} from "@/components/ui/chatcn/prompt-input"
import { SlashArgumentHint, SlashMenu } from "@/components/ui/chatcn/slash-menu"
import {
  type CaretRect,
  CHIP_CHAR,
  findTrigger,
  type MentionItem,
  type MentionKind,
  parseInline,
  parsePrompt,
  type RichPromptJSON,
  type RichPromptValue,
  type SlashCommand,
  serializePrompt,
  type TriggerChar,
} from "@/lib/chatcn-rich-input"
import { cn } from "@/lib/utils"

/* -------------------------------------------------------------------------------------------------
 * Schema
 *
 * Only what a prompt needs: paragraphs of text plus three inline atoms (mention, command,
 * variable). No marks, no lists, no StarterKit. Atoms count as one character for the caret, so
 * Backspace removes a chip whole, and they copy out as their plain text form.
 * -----------------------------------------------------------------------------------------------*/

const Doc = Node.create({ name: "doc", topNode: true, content: "paragraph+" })

const Paragraph = Node.create({
  name: "paragraph",
  group: "block",
  content: "inline*",
  parseHTML: () => [{ tag: "p" }, { tag: "div" }, { tag: "li" }],
  renderHTML: () => ["p", 0],
})

const Text = Node.create({ name: "text", group: "inline" })

type ChipAttrs = Record<string, string>

function chipNode(
  name: "mention" | "command" | "variable",
  attrs: string[],
  text: (a: ChipAttrs) => string,
) {
  return Node.create({
    name,
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,
    draggable: false,
    addAttributes() {
      return Object.fromEntries(
        attrs.map((attr) => [
          attr,
          {
            default: "",
            parseHTML: (el: HTMLElement) => el.getAttribute(`data-${attr}`) ?? "",
            renderHTML: (a: ChipAttrs) => ({ [`data-${attr}`]: a[attr] }),
          },
        ]),
      )
    },
    parseHTML: () => [{ tag: `span[data-type="${name}"]` }],
    renderHTML: ({ node, HTMLAttributes }) => [
      "span",
      { ...HTMLAttributes, "data-type": name },
      text(node.attrs as ChipAttrs),
    ],
    renderText: ({ node }) => text(node.attrs as ChipAttrs),
    addNodeView: () => ReactNodeViewRenderer(ChipView, { as: "span" }),
  })
}

const Mention = chipNode(
  "mention",
  ["id", "kind", "label", "value"],
  (a) => `@${a.value || a.label}`,
)
const Command = chipNode("command", ["name"], (a) => `/${a.name}`)
const Variable = chipNode("variable", ["name"], (a) => `{{${a.name}}}`)

const CHIP_TYPES = new Set(["mention", "command", "variable"])

/** A chip, optionally followed by one space, right before the caret. */
const CHIP_BEFORE_CARET = new RegExp(`${CHIP_CHAR} ?$`)

function ChipView({ node, selected }: NodeViewProps) {
  const rich = React.useContext(RichContext)
  const attrs = node.attrs as ChipAttrs
  const type = node.type.name
  const kind = type === "mention" ? ((attrs.kind || "file") as MentionKind) : (type as "command")
  return (
    <NodeViewWrapper as="span" contentEditable={false} data-chip={type}>
      <InlineChip
        kind={kind}
        label={type === "mention" ? attrs.label || attrs.value || "" : attrs.name || ""}
        value={attrs.value}
        icon={type === "mention" ? rich?.iconFor(attrs.id ?? "") : undefined}
        selected={selected}
      />
    </NodeViewWrapper>
  )
}

/* -------------------------------------------------------------------------------------------------
 * Undo and redo
 *
 * A small snapshot history instead of the full prosemirror-history plugin: typing bursts group
 * into one step (600 ms), inserting a chip always starts a new one.
 * -----------------------------------------------------------------------------------------------*/

interface Snapshot {
  doc: Editor["state"]["doc"]
  from: number
  to: number
}

interface HistoryStorage {
  done: Snapshot[]
  undone: Snapshot[]
  last: number
  from: number
  to: number
}

const HISTORY_META = "chatcnHistory"

function restore(editor: Editor, storage: HistoryStorage, direction: "undo" | "redo") {
  const source = direction === "undo" ? storage.done : storage.undone
  const target = direction === "undo" ? storage.undone : storage.done
  const snap = source.pop()
  if (!snap) return false
  target.push({ doc: editor.state.doc, from: storage.from, to: storage.to })
  storage.last = 0
  return editor
    .chain()
    .command(({ tr }) => {
      tr.replaceWith(0, tr.doc.content.size, snap.doc.content)
      tr.setMeta(HISTORY_META, "restore")
      return true
    })
    .setTextSelection({ from: snap.from, to: snap.to })
    .scrollIntoView()
    .run()
}

const History = Extension.create<Record<string, never>, HistoryStorage>({
  name: "chatcnHistory",
  addStorage: () => ({ done: [], undone: [], last: 0, from: 1, to: 1 }),
  onTransaction({ transaction }) {
    const storage = this.storage
    const meta = transaction.getMeta(HISTORY_META)
    if (transaction.docChanged && meta !== "restore" && meta !== "skip") {
      const now = Date.now()
      if (meta === "break" || now - storage.last > 600 || storage.done.length === 0) {
        storage.done.push({ doc: transaction.before, from: storage.from, to: storage.to })
        if (storage.done.length > 100) storage.done.shift()
      }
      storage.last = meta === "break" ? 0 : now
      storage.undone = []
    }
    storage.from = this.editor.state.selection.from
    storage.to = this.editor.state.selection.to
  },
  addKeyboardShortcuts() {
    return {
      "Mod-z": () => restore(this.editor, this.storage, "undo"),
      "Shift-Mod-z": () => restore(this.editor, this.storage, "redo"),
      "Mod-y": () => restore(this.editor, this.storage, "redo"),
    }
  },
})

/* -------------------------------------------------------------------------------------------------
 * Context
 * -----------------------------------------------------------------------------------------------*/

type MentionSource = MentionItem[] | ((query: string) => MentionItem[] | Promise<MentionItem[]>)

interface RichPromptInputHandle {
  /** The TipTap editor, once mounted. */
  editor: Editor | null
  focus: (position?: "start" | "end") => void
  clear: () => void
  /** Replaces the content. Strings parse `{{name}}` into variables. */
  setContent: (value: string | RichPromptJSON) => void
  insertText: (text: string) => void
  insertMention: (item: MentionItem) => void
  /** Inserts text with `{{variables}}` and selects the first one. */
  insertTemplate: (template: string) => void
  /** Types a trigger at the caret, opening its menu. For "@ Add context" buttons. */
  openMenu: (trigger: TriggerChar) => void
  getValue: () => RichPromptValue
}

interface RichConfig {
  mentions?: MentionSource
  recentMentions?: string[]
  commands?: SlashCommand[]
  recentCommands?: string[]
  onCommandRun?: (command: SlashCommand) => void
  onMentionSelect?: (item: MentionItem) => void
  menuSide?: "top" | "bottom" | "auto"
}

interface RichContextValue {
  handle: RichPromptInputHandle
  iconFor: (id: string) => React.ReactNode
}

const RichContext = React.createContext<RichContextValue | null>(null)

/** The editor handle from inside a `RichPromptInput`, for custom tools such as an "@" button. */
function useRichPromptInput() {
  const context = React.useContext(RichContext)
  if (!context) throw new Error("useRichPromptInput must be used inside <RichPromptInput>.")
  return context.handle
}

const EMPTY: RichPromptValue = serializePrompt({ type: "doc", content: [{ type: "paragraph" }] })

/* -------------------------------------------------------------------------------------------------
 * RichPromptInput
 * -----------------------------------------------------------------------------------------------*/

interface RichPromptInputProps
  extends Omit<PromptInputProps, "value" | "defaultValue" | "onValueChange" | "onSubmit">,
    RichConfig {
  /** Initial content: plain text (with `{{variables}}`) or editor JSON from `value.json`. */
  defaultValue?: string | RichPromptJSON
  onValueChange?: (value: RichPromptValue) => void
  /** Enter, Cmd/Ctrl+Enter or the send button. Gets the text, mentions, commands and segments. */
  onSubmit?: (value: RichPromptValue) => void
  /** Enter with unfilled variables selects the first one instead of sending. Default true. */
  requireVariables?: boolean
  /** Imperative handle: focus, clear, insert, read the value. */
  editorRef?: React.Ref<RichPromptInputHandle>
}

/**
 * The composer, with a rich editor. Same shell, slots, toolbar and send button as `PromptInput`;
 * the text area becomes a TipTap editor with inline chips for `@` mentions and `/` commands,
 * prompt variables filled with Tab, and long pastes turned into attachments.
 */
function RichPromptInput({
  defaultValue,
  onValueChange,
  onSubmit,
  requireVariables = true,
  editorRef,
  mentions,
  recentMentions,
  commands,
  recentCommands,
  onCommandRun,
  onMentionSelect,
  menuSide,
  clearOnSubmit = true,
  onPointerDown,
  children,
  ...props
}: RichPromptInputProps) {
  // Read once: the editor is uncontrolled after mount. Use `editorRef.setContent` to replace.
  const [initial] = React.useState(() =>
    typeof defaultValue === "string" ? parsePrompt(defaultValue) : defaultValue,
  )
  const [text, setText] = React.useState(() => (initial ? serializePrompt(initial).text : ""))
  const handleRef = React.useRef<RichPromptInputHandle | null>(null)
  const [announcement, setAnnouncement] = React.useState("")

  const submit = () => {
    const handle = handleRef.current
    const editor = handle?.editor
    if (!handle || !editor) return
    const value = handle.getValue()
    if (requireVariables && value.variables.length > 0) {
      selectVariable(editor, "first")
      const name = value.variables[0]
      setAnnouncement(`Fill ${name} before sending. Press Tab to move between variables.`)
      return
    }
    onSubmit?.(value)
    if (clearOnSubmit) {
      editor.chain().setMeta(HISTORY_META, "skip").clearContent(true).run()
      const storage = editor.storage as unknown as { chatcnHistory?: HistoryStorage }
      if (storage.chatcnHistory) {
        storage.chatcnHistory.done = []
        storage.chatcnHistory.undone = []
      }
    }
  }

  return (
    <PromptInput
      value={text}
      onValueChange={() => {}}
      onSubmit={submit}
      clearOnSubmit={false}
      onPointerDown={(event) => {
        onPointerDown?.(event)
        // A click on the surface (not a control, not the text) puts the caret at the end.
        const target = event.target as HTMLElement
        if (
          event.button === 0 &&
          !props.disabled &&
          !target.closest(
            "button,a,input,textarea,select,[role=button],[data-slot=attachment],[contenteditable=true]",
          )
        ) {
          handleRef.current?.focus("end")
        }
      }}
      {...props}
    >
      <RichPromptInputProvider
        initial={initial}
        handleRef={handleRef}
        editorRef={editorRef}
        onText={setText}
        onValueChange={onValueChange}
        config={{
          mentions,
          recentMentions,
          commands,
          recentCommands,
          onCommandRun,
          onMentionSelect,
          menuSide,
        }}
      >
        {children}
      </RichPromptInputProvider>
      <span aria-live="polite" className="sr-only">
        {announcement}
      </span>
    </PromptInput>
  )
}

/* -------------------------------------------------------------------------------------------------
 * Editor helpers
 * -----------------------------------------------------------------------------------------------*/

/** Positions of every unfilled variable, in document order. */
function variablePositions(editor: Editor) {
  const out: number[] = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "variable") out.push(pos)
  })
  return out
}

/** Selects the next (1), previous (-1) or first variable, wrapping. False when there are none. */
function selectVariable(editor: Editor, direction: 1 | -1 | "first") {
  const all = variablePositions(editor)
  if (all.length === 0) return false
  const { from, to } = editor.state.selection
  const next =
    direction === "first"
      ? all[0]
      : direction === 1
        ? (all.find((pos) => pos >= to) ?? all[0])
        : ([...all].reverse().find((pos) => pos < from) ?? all[all.length - 1])
  if (next === undefined) return false
  editor.chain().focus().setNodeSelection(next).scrollIntoView().run()
  return true
}

/** Whether the pointer is coarse, where Enter adds a line and the send button sends. */
function isCoarsePointer() {
  return typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches === true
}

interface ActiveTrigger {
  trigger: TriggerChar
  query: string
  from: number
  to: number
}

function sameTrigger(a: ActiveTrigger | null, b: ActiveTrigger | null) {
  return (
    a === b || (!!a && !!b && a.trigger === b.trigger && a.query === b.query && a.from === b.from)
  )
}

/* -------------------------------------------------------------------------------------------------
 * Surface: the same type scale and padding as PromptInputTextarea, per variant
 * -----------------------------------------------------------------------------------------------*/

const editorVariant: Record<PromptInputVariant, string> = {
  default: "chatcn-text-15 min-h-12 px-4 pt-3.5 pb-1.5",
  floating: "chatcn-text-15 min-h-12 px-4 pt-3.5 pb-1.5",
  minimal: "chatcn-text-15 min-h-9 px-2.5 py-1.5",
  hero: "chatcn-text-18 min-h-24 px-5 pt-5 pb-2 tracking-[-0.005em]",
}

function editorSurface(variant: PromptInputVariant) {
  return cn(
    "text-chatcn-fg block w-full [overflow-wrap:anywhere] whitespace-pre-wrap outline-none",
    "pointer-coarse:chatcn-text-16 chatcn-scroll max-h-[40vh] overflow-y-auto",
    // Past the 40vh cap, the line cut by an edge fades out instead of ending mid-glyph.
    "data-[fade-bottom]:[--chatcn-fade-bottom:20px] data-[fade-top]:[--chatcn-fade-top:20px]",
    "[mask-image:linear-gradient(to_bottom,transparent,#000_var(--chatcn-fade-top,0px),#000_calc(100%-var(--chatcn-fade-bottom,0px)),transparent)]",
    "aria-disabled:cursor-not-allowed aria-disabled:opacity-60",
    editorVariant[variant],
  )
}

/* -------------------------------------------------------------------------------------------------
 * Provider: owns the editor, inside PromptInput so it can reach submit, status and paste handling
 * -----------------------------------------------------------------------------------------------*/

interface ProviderProps {
  initial?: RichPromptJSON
  handleRef: React.RefObject<RichPromptInputHandle | null>
  editorRef?: React.Ref<RichPromptInputHandle>
  onText: (text: string) => void
  onValueChange?: (value: RichPromptValue) => void
  config: RichConfig
  children?: React.ReactNode
}

interface EditorUiState {
  trigger: ActiveTrigger | null
  empty: boolean
  /** Argument hint for a command right before the caret. */
  hint: { text: string; pos: number } | null
  activeOption?: string
}

const EditorUiContext = React.createContext<{
  editor: Editor | null
  ui: EditorUiState
  setUi: React.Dispatch<React.SetStateAction<EditorUiState>>
  config: RichConfig
  labelRef: React.RefObject<string>
  menuRef: React.RefObject<MentionMenuHandle | null>
  wrapperRef: React.RefObject<HTMLDivElement | null>
  dismissedRef: React.RefObject<number | null>
  insertMention: (item: MentionItem, range?: { from: number; to: number }) => void
  runCommand: (command: SlashCommand, range: { from: number; to: number }) => void
} | null>(null)

function RichPromptInputProvider({
  initial,
  handleRef,
  editorRef,
  onText,
  onValueChange,
  config,
  children,
}: ProviderProps) {
  const prompt = usePromptInput()
  const labelRef = React.useRef("Message")
  // Read on every view update, so variant, label and disabled changes apply without a remount.
  const attributes = React.useRef<() => Record<string, string>>(() => ({}))
  attributes.current = () => ({
    role: "textbox",
    "aria-multiline": "true",
    "aria-label": labelRef.current,
    "aria-autocomplete": "list",
    "aria-haspopup": "listbox",
    "data-slot": "rich-prompt-input-editor",
    autocorrect: "off",
    autocapitalize: "sentences",
    class: editorSurface(prompt.variant),
    ...(prompt.disabled ? { "aria-disabled": "true" } : {}),
  })
  const latest = React.useRef({ prompt, config, onText, onValueChange })
  latest.current = { prompt, config, onText, onValueChange }
  const menuRef = React.useRef<MentionMenuHandle | null>(null)
  const wrapperRef = React.useRef<HTMLDivElement | null>(null)
  const dismissedRef = React.useRef<number | null>(null)
  const editorInstance = React.useRef<Editor | null>(null)
  const [ui, setUi] = React.useState<EditorUiState>({
    trigger: null,
    empty: !initial || serializePrompt(initial).segments.length === 0,
    hint: null,
  })
  const uiRef = React.useRef(ui)
  uiRef.current = ui

  // Reads the caret context after every transaction: an open trigger, emptiness, the hint.
  const sync = React.useCallback((editor: Editor) => {
    const { state } = editor
    const sel = state.selection
    const { commands = [], mentions } = latest.current.config
    let trigger: ActiveTrigger | null = null
    let hint: EditorUiState["hint"] = null

    if (sel.empty && editor.isFocused && editor.isEditable) {
      const $from = sel.$from
      const before = $from.parent.textBetween(0, $from.parentOffset, undefined, CHIP_CHAR)
      const allowed: TriggerChar[] = []
      if (mentions) allowed.push("@")
      if (commands.length) allowed.push("/")
      const match = findTrigger(before, allowed)
      if (match) {
        const from = $from.start() + match.offset
        trigger = { trigger: match.trigger, query: match.query, from, to: sel.from }
        if (dismissedRef.current === from) trigger = null
      } else {
        dismissedRef.current = null
      }

      // Ghost usage after a command chip at the end of a line: "/review |<pr-number>".
      const atEnd = $from.parentOffset === $from.parent.content.size
      const chipAt = CHIP_BEFORE_CARET.exec(before)
      if (atEnd && chipAt && !trigger) {
        const node = state.doc.nodeAt($from.start() + chipAt.index)
        const command =
          node?.type.name === "command"
            ? commands.find((c) => c.name === node.attrs.name)
            : undefined
        if (command?.argumentHint) {
          hint = { text: (chipAt[0].length === 1 ? " " : "") + command.argumentHint, pos: sel.from }
        }
      }
    }

    const empty = state.doc.childCount === 1 && state.doc.firstChild?.childCount === 0
    const prev = uiRef.current
    if (
      !sameTrigger(prev.trigger, trigger) ||
      prev.empty !== empty ||
      JSON.stringify(prev.hint) !== JSON.stringify(hint)
    ) {
      setUi((u) => ({ ...u, trigger, empty, hint }))
    }
  }, [])

  const emit = React.useCallback((editor: Editor) => {
    const value = serializePrompt(editor.getJSON() as RichPromptJSON)
    latest.current.onText(value.text)
    latest.current.onValueChange?.(value)
  }, [])

  // The editor is created after mount, in EditorHost below: TipTap's useEditor makes a random id
  // while it renders, which a Next.js prerender rejects. It was null on the first render anyway.
  const [mounted, setMounted] = React.useState(false)
  React.useEffect(() => setMounted(true), [])
  const [editor, setEditor] = React.useState<Editor | null>(null)
  const editorOptions: UseEditorOptions = {
    immediatelyRender: false,
    extensions: [Doc, Paragraph, Text, Mention, Command, Variable, History],
    content: (initial as JSONContent | undefined) ?? undefined,
    editable: !prompt.disabled,
    editorProps: {
      attributes: () => attributes.current(),
      handleKeyDown: (view, event) => {
        const editor = editorInstance.current
        if (!editor) return false
        // An IME is composing (or Safari just confirmed with Enter): never send, never pick.
        if (event.isComposing || event.keyCode === 229) return false
        const { prompt } = latest.current

        if (uiRef.current.trigger && menuRef.current?.onKeyDown(event)) return true

        if (event.key === "Enter") {
          const mod = event.metaKey || event.ctrlKey
          if (event.shiftKey || event.altKey) {
            editor.commands.splitBlock()
            return true
          }
          const mode =
            prompt.submitOn === "auto"
              ? isCoarsePointer()
                ? "mod-enter"
                : "enter"
              : prompt.submitOn
          if (mode === "mod-enter" && !mod) {
            editor.commands.splitBlock()
            return true
          }
          if (!prompt.disabled && prompt.status === "idle") prompt.submit()
          return true
        }

        if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
          // Moves between variables while there are any; otherwise Tab leaves the editor.
          return selectVariable(editor, event.shiftKey ? -1 : 1)
        }

        // Chips go as one unit, also where the browser would step inside them.
        const sel = view.state.selection
        if (sel.empty && (event.key === "Backspace" || event.key === "Delete")) {
          const back = event.key === "Backspace"
          const node = back ? sel.$from.nodeBefore : sel.$from.nodeAfter
          if (node && CHIP_TYPES.has(node.type.name)) {
            const at = back ? sel.from - node.nodeSize : sel.from
            view.dispatch(
              view.state.tr.delete(at, at + node.nodeSize).setMeta(HISTORY_META, "break"),
            )
            return true
          }
        }
        return false
      },
      handlePaste: (_view, event) => {
        // PromptInput decides: files become attachments, long text becomes "Pasted text.txt".
        latest.current.prompt.handlePaste(
          event as unknown as React.ClipboardEvent<HTMLTextAreaElement>,
        )
        return event.defaultPrevented
      },
    },
    onCreate: ({ editor }) => {
      editorInstance.current = editor
      sync(editor)
    },
    onTransaction: ({ editor }) => sync(editor),
    onFocus: ({ editor }) => sync(editor),
    onBlur: ({ editor }) => {
      dismissedRef.current = null
      sync(editor)
    },
    onUpdate: ({ editor }) => emit(editor),
  }
  editorInstance.current = editor

  React.useEffect(() => {
    if (!editor) return
    editor.setEditable(!prompt.disabled)
    editor.setOptions({})
  }, [editor, prompt.disabled, prompt.variant])

  const insertMention = React.useCallback(
    (item: MentionItem, range?: { from: number; to: number }) => {
      const editor = editorInstance.current
      if (!editor) return
      const at = range ?? { from: editor.state.selection.from, to: editor.state.selection.to }
      const after = editor.state.doc.textBetween(
        at.to,
        Math.min(at.to + 1, editor.state.doc.content.size - 1),
        "\n",
        CHIP_CHAR,
      )
      editor
        .chain()
        .focus()
        .setMeta(HISTORY_META, "break")
        .insertContentAt(at, [
          {
            type: "mention",
            attrs: {
              id: item.id,
              kind: item.kind,
              label: item.label,
              value: item.value ?? item.label,
            },
          },
          ...(after === " " ? [] : [{ type: "text", text: " " }]),
        ])
        .run()
      if (after === " ") editor.commands.setTextSelection(editor.state.selection.from + 1)
      latest.current.config.onMentionSelect?.(item)
    },
    [],
  )

  const runCommand = React.useCallback(
    (command: SlashCommand, range: { from: number; to: number }) => {
      const editor = editorInstance.current
      if (!editor) return
      const { onCommandRun } = latest.current.config
      if (command.immediate) {
        editor.chain().focus().deleteRange(range).run()
        onCommandRun?.(command)
        return
      }
      if (command.template) {
        insertTemplateAt(editor, command.template, range)
        onCommandRun?.(command)
        return
      }
      editor
        .chain()
        .focus()
        .setMeta(HISTORY_META, "break")
        .insertContentAt(range, [
          { type: "command", attrs: { name: command.name } },
          { type: "text", text: " " },
        ])
        .run()
      onCommandRun?.(command)
    },
    [],
  )

  const handle = React.useMemo<RichPromptInputHandle>(
    () => ({
      get editor() {
        return editorInstance.current
      },
      focus: (position = "end") => editorInstance.current?.commands.focus(position),
      clear: () => editorInstance.current?.commands.clearContent(true),
      setContent: (value) =>
        editorInstance.current?.commands.setContent(
          (typeof value === "string" ? parsePrompt(value) : value) as JSONContent,
          { emitUpdate: true },
        ),
      insertText: (text) => editorInstance.current?.chain().focus().insertContent(text).run(),
      insertMention: (item) => insertMention(item),
      insertTemplate: (template) => {
        const editor = editorInstance.current
        if (!editor) return
        const { from, to } = editor.state.selection
        insertTemplateAt(editor, template, { from, to })
      },
      openMenu: (trigger) => {
        const editor = editorInstance.current
        if (!editor) return
        const { $from } = editor.state.selection
        const before = $from.parent.textBetween(0, $from.parentOffset, undefined, CHIP_CHAR)
        const space = before.length > 0 && !/\s$/.test(before) ? " " : ""
        dismissedRef.current = null
        editor
          .chain()
          .focus()
          .insertContent(space + trigger)
          .run()
      },
      getValue: () => {
        const editor = editorInstance.current
        return editor ? serializePrompt(editor.getJSON() as RichPromptJSON) : EMPTY
      },
    }),
    [insertMention],
  )
  handleRef.current = handle
  React.useImperativeHandle(editorRef, () => handle, [handle])

  const icons = React.useMemo(() => {
    const map = new Map<string, React.ReactNode>()
    if (Array.isArray(config.mentions)) {
      for (const item of config.mentions) if (item.icon) map.set(item.id, item.icon)
    }
    return map
  }, [config.mentions])
  const rich = React.useMemo<RichContextValue>(
    () => ({ handle, iconFor: (id) => icons.get(id) }),
    [handle, icons],
  )

  return (
    <RichContext.Provider value={rich}>
      <EditorUiContext.Provider
        value={{
          editor,
          ui,
          setUi,
          config,
          labelRef,
          menuRef,
          wrapperRef,
          dismissedRef,
          insertMention,
          runCommand,
        }}
      >
        {mounted ? <EditorHost options={editorOptions} onEditor={setEditor} /> : null}
        {children}
      </EditorUiContext.Provider>
    </RichContext.Provider>
  )
}

/** Creates the TipTap editor once mounted and hands it up; renders nothing itself. */
function EditorHost({
  options,
  onEditor,
}: {
  options: UseEditorOptions
  onEditor: (editor: Editor | null) => void
}) {
  const editor = useEditor(options)
  React.useEffect(() => {
    onEditor(editor)
  }, [editor, onEditor])
  React.useEffect(() => () => onEditor(null), [onEditor])
  return null
}

function insertTemplateAt(editor: Editor, template: string, range: { from: number; to: number }) {
  const lines = template.split("\n")
  const content =
    lines.length === 1
      ? parseInline(lines[0] ?? "")
      : lines.map((line) => ({ type: "paragraph", content: parseInline(line) }))
  editor
    .chain()
    .focus()
    .setMeta(HISTORY_META, "break")
    .insertContentAt(range, content as JSONContent[])
    .run()
  // Start on the first variable inside what was just inserted.
  const first = variablePositions(editor).find((pos) => pos >= range.from)
  if (first !== undefined) editor.chain().setNodeSelection(first).scrollIntoView().run()
}

/* -------------------------------------------------------------------------------------------------
 * Editor surface
 * -----------------------------------------------------------------------------------------------*/

interface RichPromptInputEditorProps extends React.ComponentProps<"div"> {
  placeholder?: string
  /** Accessible name. Default "Message". */
  "aria-label"?: string
  /** Second line of the mention menu's empty state. */
  mentionEmptyHint?: React.ReactNode
}

/**
 * The editable area, in place of `PromptInputTextarea`. Grows to 40% of the viewport, then
 * scrolls. Shows the mention and slash menus at the caret and the argument hint after commands.
 */
function RichPromptInputEditor({
  placeholder = "Ask anything, @ to mention, / for commands…",
  "aria-label": ariaLabel = "Message",
  mentionEmptyHint,
  className,
  ...props
}: RichPromptInputEditorProps) {
  const context = React.useContext(EditorUiContext)
  if (!context) throw new Error("RichPromptInputEditor must be used inside <RichPromptInput>.")
  const {
    editor,
    ui,
    config,
    labelRef,
    menuRef,
    wrapperRef,
    dismissedRef,
    insertMention,
    runCommand,
  } = context
  const { variant, disabled } = usePromptInput()
  const menuId = React.useId().replace(/:/g, "")
  const listId = `chatcn-rich-menu-${menuId}`

  labelRef.current = ariaLabel
  React.useEffect(() => {
    if (editor && editor.view.dom.getAttribute("aria-label") !== ariaLabel) editor.setOptions({})
  }, [editor, ariaLabel])

  // Combobox state on the editor element. ProseMirror leaves attributes it did not set alone.
  const trigger = ui.trigger
  React.useEffect(() => {
    const dom = editor?.view.dom
    if (!dom) return
    // A multiline textbox cannot carry aria-expanded; aria-controls and aria-activedescendant tie
    // it to the open list instead.
    if (trigger) {
      dom.setAttribute("aria-controls", listId)
    } else {
      dom.removeAttribute("aria-controls")
      dom.removeAttribute("aria-activedescendant")
    }
  }, [editor, trigger, listId])
  const onActiveChange = React.useCallback(
    (id: string | undefined) => {
      const dom = editor?.view.dom
      if (!dom) return
      if (id) dom.setAttribute("aria-activedescendant", id)
      else dom.removeAttribute("aria-activedescendant")
    },
    [editor],
  )

  // Fade only the edges that hide text. Written straight onto the editor element (ProseMirror
  // leaves attributes it did not set alone), so typing never re-renders React for it.
  React.useEffect(() => {
    const dom = editor?.view.dom
    if (!editor || !dom) return
    const update = () => {
      const top = dom.scrollTop > 1
      const bottom = dom.scrollHeight - dom.clientHeight - dom.scrollTop > 1
      dom.toggleAttribute("data-fade-top", top)
      dom.toggleAttribute("data-fade-bottom", bottom)
    }
    update()
    dom.addEventListener("scroll", update, { passive: true })
    editor.on("update", update)
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update)
    observer?.observe(dom)
    return () => {
      dom.removeEventListener("scroll", update)
      editor.off("update", update)
      observer?.disconnect()
    }
  }, [editor])

  // Measure the hint after the chip's node view has rendered, and again on scroll and resize.
  const hint = ui.hint
  const [hintAt, setHintAt] = React.useState<{ top: number; start: number } | null>(null)
  React.useLayoutEffect(() => {
    const wrapper = wrapperRef.current
    if (!editor || !hint || !wrapper) {
      setHintAt(null)
      return
    }
    const measure = () => {
      try {
        const caret = editor.view.coordsAtPos(hint.pos)
        const box = wrapper.getBoundingClientRect()
        const rtl = getComputedStyle(editor.view.dom).direction === "rtl"
        setHintAt({
          top: (caret.top + caret.bottom) / 2 - box.top,
          start: rtl ? box.right - caret.left : caret.left - box.left,
        })
      } catch {
        setHintAt(null)
      }
    }
    measure()
    const frame = requestAnimationFrame(measure)
    const dom = editor.view.dom
    dom.addEventListener("scroll", measure, { passive: true })
    window.addEventListener("resize", measure)
    return () => {
      cancelAnimationFrame(frame)
      dom.removeEventListener("scroll", measure)
      window.removeEventListener("resize", measure)
    }
  }, [editor, hint, wrapperRef])

  const anchor = React.useMemo(() => {
    if (!editor || !trigger) return null
    const from = trigger.from
    return (): CaretRect | null => {
      try {
        const c = editor.view.coordsAtPos(from)
        return { top: c.top, bottom: c.bottom, left: c.left, right: c.right }
      } catch {
        return null
      }
    }
  }, [editor, trigger?.from, trigger])
  const dir =
    editor && typeof window !== "undefined" && getComputedStyle(editor.view.dom).direction === "rtl"
      ? "rtl"
      : "ltr"

  const close = () => {
    if (trigger) dismissedRef.current = trigger.from
    context.setUi((u) => ({ ...u, trigger: null }))
  }

  // Async mention sources: latest request wins, earlier results stay until it lands.
  const [remote, setRemote] = React.useState<{ query: string; items: MentionItem[] }>()
  const [loading, setLoading] = React.useState(false)
  const source = config.mentions
  const mentionQuery = trigger?.trigger === "@" ? trigger.query : undefined
  React.useEffect(() => {
    if (typeof source !== "function" || mentionQuery === undefined) return
    let live = true
    const result = source(mentionQuery)
    if (Array.isArray(result)) {
      setRemote({ query: mentionQuery, items: result })
      setLoading(false)
    } else {
      setLoading(true)
      result
        .then((items) => {
          if (live) setRemote({ query: mentionQuery, items })
        })
        .finally(() => {
          if (live) setLoading(false)
        })
    }
    return () => {
      live = false
    }
  }, [source, mentionQuery])

  const shared = {
    open: true,
    onOpenChange: (open: boolean) => {
      if (!open) close()
    },
    anchor,
    side: config.menuSide ?? "auto",
    menuRef,
    onActiveChange,
    listId,
    dir,
  } as const

  return (
    <div
      ref={wrapperRef}
      data-slot="rich-prompt-input"
      className={cn("relative min-w-0", variant === "minimal" && "flex-1", className)}
      {...props}
    >
      {editor ? (
        <EditorContent editor={editor} />
      ) : (
        // Same box before the editor mounts, so nothing shifts on hydration.
        <div aria-hidden="true" className={editorSurface(variant)} />
      )}
      {ui.empty ? (
        <div
          aria-hidden="true"
          className={cn(
            "text-chatcn-fg-subtle pointer-events-none absolute inset-x-0 top-0 truncate select-none",
            editorVariant[variant],
            "min-h-0",
            disabled && "opacity-60",
          )}
        >
          {placeholder}
        </div>
      ) : null}
      {hint && hintAt ? (
        <SlashArgumentHint
          className={cn(
            "absolute max-w-full -translate-y-1/2 truncate font-sans",
            editorVariant[variant],
            "min-h-0 p-0",
          )}
          style={{ top: hintAt.top, insetInlineStart: hintAt.start }}
        >
          {hint.text}
        </SlashArgumentHint>
      ) : null}

      {trigger?.trigger === "@" && config.mentions ? (
        <MentionMenu
          {...shared}
          items={typeof config.mentions === "function" ? (remote?.items ?? []) : config.mentions}
          filter={typeof config.mentions !== "function"}
          loading={loading}
          query={trigger.query}
          recent={config.recentMentions}
          emptyHint={mentionEmptyHint}
          onSelect={(item) => insertMention(item, { from: trigger.from, to: trigger.to })}
        />
      ) : null}
      {trigger?.trigger === "/" && config.commands?.length ? (
        <SlashMenu
          {...shared}
          commands={config.commands}
          query={trigger.query}
          recent={config.recentCommands}
          onSelect={(command) => runCommand(command, { from: trigger.from, to: trigger.to })}
        />
      ) : null}
    </div>
  )
}

export type {
  MentionSource,
  RichPromptInputEditorProps,
  RichPromptInputHandle,
  RichPromptInputProps,
}
export { RichPromptInput, RichPromptInputEditor, useRichPromptInput }
