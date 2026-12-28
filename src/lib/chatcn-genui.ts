import * as React from "react"
import { z } from "zod"
import { Button } from "@/components/ui/chatcn/button"
import { CalculatorWidget } from "@/components/ui/chatcn/calculator-widget"
import { CardCarousel } from "@/components/ui/chatcn/card-carousel"
import { Chart } from "@/components/ui/chatcn/chart"
import { ComparisonTable } from "@/components/ui/chatcn/comparison-table"
import { ConfirmationCard } from "@/components/ui/chatcn/confirmation-card"
import { FormWidget } from "@/components/ui/chatcn/form-widget"
import { MapPlaceholder } from "@/components/ui/chatcn/map-placeholder"
import { StatCard, StatCardGroup } from "@/components/ui/chatcn/stat-card"
import { TimelineWidget } from "@/components/ui/chatcn/timeline-widget"
import { WeatherCard } from "@/components/ui/chatcn/weather-card"
import { CircleAlertIcon } from "@/lib/chatcn-icons"
import { parsePartialJson } from "@/lib/chatcn-partial-json"
import { cn } from "@/lib/utils"

/* -------------------------------------------------------------------------------------------------
 * Schemas: the JSON a model may send. Mirrors each widget's serializable props.
 * -----------------------------------------------------------------------------------------------*/

const str = z.string()
const num = z.number()
const strs = z.array(z.string())

const chartProps = z.object({
  type: z.enum(["bar", "line", "area", "proportion"]).optional(),
  title: str.optional(),
  description: str.optional(),
  data: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
  xKey: str.optional(),
  series: z
    .array(z.union([str, z.object({ key: str, label: str.optional() })]))
    .max(6)
    .optional(),
  layout: z.enum(["vertical", "horizontal"]).optional(),
  stacked: z.boolean().optional(),
  height: num.min(80).max(480).optional(),
  valueFormat: z.enum(["number", "compact", "percent", "currency"]).optional(),
  unit: str.optional(),
  currency: str.optional(),
  domain: z.tuple([num, num]).optional(),
  expectedCount: num.int().optional(),
  valueLabels: z.enum(["auto", "all", "none"]).optional(),
  highlight: str.optional(),
  summary: str.optional(),
  footer: str.optional(),
  headline: z
    .object({
      value: z.union([num, str]),
      delta: num.optional(),
      deltaFormat: z.enum(["number", "compact", "percent", "currency"]).optional(),
      label: str.optional(),
      goodDirection: z.enum(["up", "down", "neutral"]).optional(),
    })
    .optional(),
  curve: z.enum(["smooth", "linear"]).optional(),
  proportionStyle: z.enum(["bar", "donut"]).optional(),
})

const statProps = z.object({
  label: str,
  value: z.union([num, str]),
  format: z.enum(["number", "compact", "percent", "currency"]).optional(),
  unit: str.optional(),
  currency: str.optional(),
  delta: z
    .object({
      value: num,
      format: z.enum(["number", "compact", "percent", "currency"]).optional(),
      label: str.optional(),
    })
    .optional(),
  goodDirection: z.enum(["up", "down", "neutral"]).optional(),
  trend: z.array(num).optional(),
  trendStyle: z.enum(["line", "bars"]).optional(),
  target: z.union([num, z.object({ value: num, label: str.optional() })]).optional(),
  hint: str.optional(),
})

const statsProps = z.object({ items: z.array(statProps) })

const comparisonProps = z.object({
  title: str.optional(),
  description: str.optional(),
  options: z.array(
    z.object({
      id: str,
      name: str,
      description: str.optional(),
      values: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
        .optional(),
      recommended: z.boolean().optional(),
    }),
  ),
  attributes: z.array(
    z.object({
      key: str,
      label: str,
      type: z.enum(["text", "number", "currency", "boolean", "rating"]).optional(),
      better: z.enum(["higher", "lower"]).optional(),
      unit: str.optional(),
      hint: str.optional(),
    }),
  ),
  currency: str.optional(),
  selectable: z.boolean().optional(),
  footer: str.optional(),
  expectedOptions: num.int().optional(),
})

const formProps = z.object({
  title: str.optional(),
  description: str.optional(),
  fields: z.array(
    z.object({
      name: str,
      label: str,
      type: z
        .enum([
          "text",
          "email",
          "url",
          "tel",
          "number",
          "date",
          "textarea",
          "select",
          "radio",
          "checkbox",
        ])
        .optional(),
      required: z.boolean().optional(),
      placeholder: str.optional(),
      hint: str.optional(),
      options: z
        .array(z.object({ value: str, label: str, description: str.optional() }))
        .optional(),
      min: num.optional(),
      max: num.optional(),
      step: num.optional(),
      minLength: num.int().optional(),
      maxLength: num.int().optional(),
      pattern: str.optional(),
      patternMessage: str.optional(),
      defaultValue: z.union([str, num, z.boolean()]).optional(),
      width: z.enum(["full", "half"]).optional(),
    }),
  ),
  submitLabel: str.optional(),
  cancelLabel: str.optional(),
  expectedFields: num.int().optional(),
})

const calculatorProps = z.object({
  title: str.optional(),
  description: str.optional(),
  inputs: z.array(
    z.object({
      name: str,
      label: str,
      min: num,
      max: num,
      step: num.optional(),
      defaultValue: num.optional(),
      format: z.enum(["number", "currency", "percent", "integer"]).optional(),
      unit: str.optional(),
      hint: str.optional(),
    }),
  ),
  outputs: z.array(
    z.object({
      name: str,
      label: str,
      formula: str,
      format: z.enum(["number", "currency", "percent", "integer"]).optional(),
      unit: str.optional(),
      primary: z.boolean().optional(),
      hint: str.optional(),
    }),
  ),
  breakdown: z.array(z.object({ label: str, formula: str })).optional(),
  currency: str.optional(),
  submitLabel: str.optional(),
})

const carouselProps = z.object({
  title: str.optional(),
  description: str.optional(),
  items: z.array(
    z.object({
      id: str,
      title: str,
      subtitle: str.optional(),
      image: str.optional(),
      imageAlt: str.optional(),
      price: str.optional(),
      rating: num.min(0).max(5).optional(),
      reviews: num.optional(),
      meta: strs.optional(),
      badge: str.optional(),
      href: str.optional(),
    }),
  ),
  expectedCount: num.int().optional(),
})

const mapProps = z.object({
  name: str.optional(),
  address: str.optional(),
  lat: num.min(-90).max(90).optional(),
  lng: num.min(-180).max(180).optional(),
  meta: strs.optional(),
  src: str.optional(),
})

const conditions = z.enum([
  "clear",
  "clear-night",
  "partly-cloudy",
  "cloudy",
  "rain",
  "storm",
  "snow",
  "wind",
  "fog",
])

const weatherProps = z.object({
  location: str,
  updated: str.optional(),
  unit: z.enum(["C", "F"]).optional(),
  temp: num,
  condition: conditions.optional(),
  summary: str.optional(),
  high: num.optional(),
  low: num.optional(),
  feelsLike: num.optional(),
  humidity: num.optional(),
  wind: str.optional(),
  hourly: z
    .array(
      z.object({ time: str, temp: num, condition: conditions.optional(), precip: num.optional() }),
    )
    .optional(),
  daily: z
    .array(
      z.object({
        day: str,
        high: num,
        low: num,
        condition: conditions.optional(),
        precip: num.optional(),
      }),
    )
    .optional(),
})

const timelineProps = z.object({
  title: str.optional(),
  description: str.optional(),
  variant: z.enum(["events", "steps"]).optional(),
  items: z.array(
    z.object({
      id: str,
      title: str,
      time: str.optional(),
      description: str.optional(),
      meta: strs.optional(),
      status: z.enum(["done", "current", "upcoming", "skipped"]).optional(),
      group: str.optional(),
    }),
  ),
  expectedCount: num.int().optional(),
})

const confirmationProps = z.object({
  title: str,
  description: str.optional(),
  source: str.optional(),
  details: z.array(z.object({ label: str, value: str, detail: str.optional() })).optional(),
  lineItems: z.array(z.object({ label: str, amount: num, detail: str.optional() })).optional(),
  total: z.object({ label: str.optional(), amount: num }).optional(),
  currency: str.optional(),
  note: str.optional(),
  confirmLabel: str.optional(),
  cancelLabel: str.optional(),
  expiresAt: num.optional(),
})

const textProps = z.object({
  text: str,
  variant: z.enum(["body", "heading", "muted"]).optional(),
})

const buttonProps = z.object({
  label: str,
  action: str,
  variant: z.enum(["solid", "outline", "ghost"]).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
})

/** Props schema for every widget type. Extend it to register your own. */
const genuiSchemas = {
  chart: chartProps,
  stat: statProps,
  stats: statsProps,
  comparison: comparisonProps,
  form: formProps,
  calculator: calculatorProps,
  carousel: carouselProps,
  map: mapProps,
  weather: weatherProps,
  timeline: timelineProps,
  confirmation: confirmationProps,
  text: textProps,
  button: buttonProps,
} as const

type GenUIWidgetType = keyof typeof genuiSchemas

type GenUIWidgetSpec = {
  [K in GenUIWidgetType]: { type: K; id?: string; props: z.infer<(typeof genuiSchemas)[K]> }
}[GenUIWidgetType]

interface GenUIStackSpec {
  type: "stack"
  id?: string
  props?: { direction?: "row" | "column"; gap?: "sm" | "md" | "lg"; columns?: number }
  children: GenUISpec[]
}

/** A validated spec: one widget, or a stack of widgets and stacks. */
type GenUISpec = GenUIWidgetSpec | GenUIStackSpec

const widgetSpecSchema = z.discriminatedUnion(
  "type",
  (Object.keys(genuiSchemas) as GenUIWidgetType[]).map((type) =>
    z.object({ type: z.literal(type), id: str.optional(), props: genuiSchemas[type] }),
  ) as unknown as [z.ZodObject, ...z.ZodObject[]],
)

const stackSpecSchema = z.object({
  type: z.literal("stack"),
  id: str.optional(),
  props: z
    .object({
      direction: z.enum(["row", "column"]).optional(),
      gap: z.enum(["sm", "md", "lg"]).optional(),
      columns: num.int().min(1).max(4).optional(),
    })
    .optional(),
  // One level of nesting keeps the schema small enough for tool definitions.
  children: z.array(widgetSpecSchema),
})

/** The full spec schema: a widget or a stack of widgets. */
const genuiSpecSchema = z.union([widgetSpecSchema, stackSpecSchema])

/**
 * JSON Schema for a `render_ui` tool, so a model can be asked to call it.
 * Pass a widget type for a single-widget tool such as `show_chart`.
 */
function genuiJsonSchema(type?: GenUIWidgetType) {
  return z.toJSONSchema(type ? genuiSchemas[type] : genuiSpecSchema)
}

/* -------------------------------------------------------------------------------------------------
 * Lenient validation for streaming input
 * -----------------------------------------------------------------------------------------------*/

type AnySchema = z.ZodType

const WRAPPERS = new Set([
  "optional",
  "nullable",
  "default",
  "catch",
  "readonly",
  "prefault",
  "nonoptional",
])

function unwrap(schema: AnySchema): AnySchema {
  let s = schema
  for (let i = 0; i < 8; i++) {
    const def = (s as unknown as { _zod: { def: { type: string; innerType?: AnySchema } } })._zod
      .def
    if (!WRAPPERS.has(def.type) || !def.innerType) return s
    s = def.innerType
  }
  return s
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Keeps every part of `value` that already satisfies `schema`. With `holdTail`, the last element
 * of each array is dropped because it may still be mid-write.
 */
function lenient(schema: AnySchema, value: unknown, holdTail: boolean): unknown {
  const s = unwrap(schema)
  if (s instanceof z.ZodObject && isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, sub] of Object.entries(s.shape as Record<string, AnySchema>)) {
      if (!(key in value)) continue
      const v = lenient(sub, value[key], holdTail)
      if (v !== undefined) out[key] = v
    }
    return out
  }
  if (s instanceof z.ZodRecord && isRecord(value)) {
    const valueSchema = (s as unknown as { valueType: AnySchema }).valueType
    const out: Record<string, unknown> = {}
    for (const [key, v] of Object.entries(value)) {
      const parsed = lenient(valueSchema, v, holdTail)
      if (parsed !== undefined) out[key] = parsed
    }
    return out
  }
  if (s instanceof z.ZodArray && Array.isArray(value)) {
    const items = holdTail ? value.slice(0, -1) : value
    return items
      .map((v) => lenient(s.element as AnySchema, v, holdTail))
      .filter((v) => v !== undefined)
  }
  const parsed = schema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/* -------------------------------------------------------------------------------------------------
 * Resolving: raw text or object in, a render tree out.
 * -----------------------------------------------------------------------------------------------*/

interface GenUIIssue {
  /** Dotted path inside the spec, for example `props.data.3.value`. */
  path: string
  message: string
}

type GenUINode =
  | {
      kind: "widget"
      type: GenUIWidgetType
      id: string
      props: Record<string, unknown>
      /** Props are partial because the spec is still streaming. */
      partial: boolean
      issues: GenUIIssue[]
    }
  | {
      kind: "stack"
      id: string
      props: NonNullable<GenUIStackSpec["props"]>
      children: GenUINode[]
    }
  /** A widget whose type has not arrived yet, or one this renderer does not know. */
  | { kind: "pending"; id: string }
  | { kind: "unknown"; id: string; type: string }

interface GenUIResolved {
  node: GenUINode | null
  /** The input held one finished JSON value. */
  complete: boolean
}

function toIssues(error: z.ZodError, prefix: string): GenUIIssue[] {
  return error.issues.slice(0, 5).map((issue) => ({
    path: [prefix, ...issue.path.map(String)].filter(Boolean).join("."),
    message: issue.message,
  }))
}

interface ResolveMode {
  /** The spec is still streaming: widgets get `streaming` and lenient props. */
  partial: boolean
  /** The newest array items may be mid-write: hold them back. */
  holdTail: boolean
}

function resolveNode(raw: unknown, mode: ResolveMode, path: string): GenUINode | null {
  if (!isRecord(raw)) return mode.partial ? { kind: "pending", id: path } : null
  const type = typeof raw.type === "string" ? raw.type : undefined
  const id = typeof raw.id === "string" ? raw.id : path
  if (type === "stack") {
    const children = Array.isArray(raw.children) ? raw.children : []
    const done: ResolveMode = { partial: false, holdTail: false }
    const nodes = children
      .map((c, i) =>
        // Earlier children are finished once a later one has started; the last one may not be.
        resolveNode(c, i === children.length - 1 ? mode : done, `${path}.${i}`),
      )
      .filter((n): n is GenUINode => n !== null)
    const props = isRecord(raw.props)
      ? (lenient(stackSpecSchema.shape.props, raw.props, false) as GenUIStackSpec["props"])
      : {}
    return { kind: "stack", id, props: props ?? {}, children: nodes }
  }
  if (!type || !(type in genuiSchemas)) {
    if (mode.partial) return { kind: "pending", id }
    return { kind: "unknown", id, type: type ?? "(missing)" }
  }
  const widget = type as GenUIWidgetType
  const schema = genuiSchemas[widget] as AnySchema
  const rawProps = isRecord(raw.props) ? raw.props : {}
  if (mode.partial) {
    const props = (lenient(schema, rawProps, mode.holdTail) as Record<string, unknown>) ?? {}
    return { kind: "widget", type: widget, id, props, partial: true, issues: [] }
  }
  const parsed = schema.safeParse(rawProps)
  if (parsed.success) {
    const props = parsed.data as Record<string, unknown>
    return { kind: "widget", type: widget, id, props, partial: false, issues: [] }
  }
  const props = (lenient(schema, rawProps, false) as Record<string, unknown>) ?? {}
  return {
    kind: "widget",
    type: widget,
    id,
    props,
    partial: false,
    issues: toIssues(parsed.error, "props"),
  }
}

/**
 * Turn a spec (an object, A2UI messages, or JSON text that may still be streaming) into a render
 * tree. Pure: safe to call in render, on the server or in tests.
 */
function resolveGenUI(input: unknown, options: { streaming?: boolean } = {}): GenUIResolved {
  let raw = input
  let complete = true
  if (typeof input === "string") {
    const parsed = parsePartialJson(input)
    raw = parsed.value
    complete = parsed.complete
  }
  const partial = Boolean(options.streaming)
  // Parsed objects from a runtime may be partial too; only finished JSON text proves otherwise.
  const holdTail = partial && (typeof input !== "string" || !complete)
  if (raw === undefined) return { node: partial ? { kind: "pending", id: "root" } : null, complete }
  if (isA2UI(raw)) raw = fromA2UI(raw)
  return { node: resolveNode(raw, { partial, holdTail }, "root"), complete }
}

/* -------------------------------------------------------------------------------------------------
 * A2UI: adjacency-list component trees with literal value wrappers.
 * -----------------------------------------------------------------------------------------------*/

interface A2UIComponent {
  id: string
  component: Record<string, Record<string, unknown>>
}

type A2UIMessage =
  | { surfaceUpdate: { surfaceId?: string; components: A2UIComponent[] } }
  | { beginRendering: { surfaceId?: string; root: string } }
  | { dataModelUpdate: { surfaceId?: string; path?: string; contents: unknown } }

function isA2UI(
  value: unknown,
): value is A2UIMessage[] | { components: A2UIComponent[]; root?: string } {
  if (Array.isArray(value))
    return value.some((m) => isRecord(m) && ("surfaceUpdate" in m || "beginRendering" in m))
  return isRecord(value) && Array.isArray(value.components) && !("type" in value)
}

/** Unwraps `{ literalString }`, `{ literalNumber }`, `{ literalBoolean }` and `{ path }` bindings. */
function unwrapA2UI(value: unknown, data: Record<string, unknown>): unknown {
  if (Array.isArray(value)) return value.map((v) => unwrapA2UI(v, data))
  if (!isRecord(value)) return value
  if ("literalString" in value) return value.literalString
  if ("literalNumber" in value) return value.literalNumber
  if ("literalBoolean" in value) return value.literalBoolean
  if ("literalArray" in value) return unwrapA2UI(value.literalArray, data)
  if ("path" in value && typeof value.path === "string" && Object.keys(value).length === 1) {
    return value.path
      .split("/")
      .filter(Boolean)
      .reduce<unknown>(
        (acc, key) =>
          isRecord(acc) || Array.isArray(acc) ? (acc as Record<string, unknown>)[key] : undefined,
        data,
      )
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unwrapA2UI(v, data)]))
}

/** A2UI component names to chatcn widget types. Unlisted names are tried in kebab case. */
const A2UI_NAMES: Record<string, GenUIWidgetType | "stack"> = {
  Column: "stack",
  Row: "stack",
  List: "stack",
  Card: "stack",
  Text: "text",
  Button: "button",
  Chart: "chart",
  Stat: "stat",
  Stats: "stats",
  ComparisonTable: "comparison",
  Form: "form",
  Calculator: "calculator",
  Carousel: "carousel",
  Map: "map",
  Weather: "weather",
  Timeline: "timeline",
  Confirmation: "confirmation",
}

/**
 * Converts A2UI-style input to a chatcn spec: an array of `surfaceUpdate` / `beginRendering` /
 * `dataModelUpdate` messages, or `{ components, root }`. Layout components map to stacks, `Text`
 * to text (`usageHint` h1 to h3 become headings), `Button` to an action button, and custom
 * component names (`Chart`, `Weather`, ...) to our widgets with their properties as props.
 */
function fromA2UI(
  input:
    | A2UIMessage[]
    | { components: A2UIComponent[]; root?: string; data?: Record<string, unknown> },
): GenUISpec | null {
  const components = new Map<string, A2UIComponent>()
  let root: string | undefined
  let data: Record<string, unknown> = {}
  if (Array.isArray(input)) {
    for (const message of input) {
      if (!isRecord(message)) continue
      if ("surfaceUpdate" in message)
        for (const c of message.surfaceUpdate.components ?? []) components.set(c.id, c)
      if ("beginRendering" in message) root = message.beginRendering.root
      if ("dataModelUpdate" in message && isRecord(message.dataModelUpdate.contents))
        data = { ...data, ...message.dataModelUpdate.contents }
    }
  } else {
    for (const c of input.components) components.set(c.id, c)
    root = input.root
    data = input.data ?? {}
  }
  root ??= [...components.keys()][0]
  if (!root) return null

  const seen = new Set<string>()
  const build = (id: string): GenUISpec | null => {
    const entry = components.get(id)
    if (!entry || seen.has(id)) return null
    seen.add(id)
    const [name, rawProps = {}] = Object.entries(entry.component)[0] ?? []
    if (!name) return null
    const props = unwrapA2UI(rawProps, data) as Record<string, unknown>
    const kebab = name.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()
    const type =
      A2UI_NAMES[name] ?? (kebab in genuiSchemas ? (kebab as GenUIWidgetType) : undefined)
    if (type === "stack") {
      const childIds =
        isRecord(rawProps.children) && Array.isArray(rawProps.children.explicitList)
          ? (rawProps.children.explicitList as string[])
          : typeof rawProps.child === "string"
            ? [rawProps.child]
            : []
      const children = childIds.map(build).filter((c): c is GenUISpec => c !== null)
      return {
        type: "stack",
        id,
        props: { direction: name === "Row" ? "row" : "column", gap: name === "Card" ? "sm" : "md" },
        children: children as GenUIWidgetSpec[],
      }
    }
    if (type === "text") {
      const hint = typeof props.usageHint === "string" ? props.usageHint : ""
      return {
        type: "text",
        id,
        props: {
          text: String(props.text ?? ""),
          variant: /^h[1-3]$/.test(hint) ? "heading" : hint === "caption" ? "muted" : "body",
        },
      }
    }
    if (type === "button") {
      const childText =
        typeof rawProps.child === "string"
          ? components.get(rawProps.child)?.component.Text
          : undefined
      const label = String(props.label ?? unwrapA2UI(childText?.text, data) ?? "Continue")
      const action = isRecord(props.action)
        ? String(props.action.name ?? "action")
        : String(props.action ?? "action")
      const payload =
        isRecord(props.action) && isRecord(props.action.context) ? props.action.context : undefined
      return {
        type: "button",
        id,
        props: {
          label,
          action,
          ...(payload ? { payload } : {}),
          variant: props.primary ? "solid" : "outline",
        },
      }
    }
    if (type) return { type, id, props } as GenUIWidgetSpec
    return { type: name as GenUIWidgetType, id, props } as GenUIWidgetSpec
  }
  return build(root)
}

/* -------------------------------------------------------------------------------------------------
 * Actions: everything a widget can send back to the agent.
 * -----------------------------------------------------------------------------------------------*/

type GenUIAction =
  | { type: "form.submit"; widgetId: string; values: Record<string, unknown> }
  | { type: "form.cancel"; widgetId: string }
  | { type: "confirm"; widgetId: string }
  | { type: "cancel"; widgetId: string }
  | { type: "select"; widgetId: string; item: unknown }
  | {
      type: "calculator.submit"
      widgetId: string
      values: Record<string, number>
      results: Record<string, number>
    }
  | { type: "button"; widgetId: string; action: string; payload?: Record<string, unknown>; label?: string }

/** Return a promise from `confirm` or `form.submit` to show progress; reject to show the error. */
type GenUIActionHandler = (action: GenUIAction) => unknown

/* -------------------------------------------------------------------------------------------------
 * Rendering
 * -----------------------------------------------------------------------------------------------*/

interface GenUIRenderContext {
  streaming: boolean
  onAction?: GenUIActionHandler
}

type GenUIRenderer = (
  props: Record<string, unknown>,
  context: GenUIRenderContext & { id: string; partial: boolean; issues: GenUIIssue[] },
) => React.ReactNode

const h = React.createElement

// biome-ignore lint/suspicious/noExplicitAny: widget props are validated by the schemas above
type Loose = any

/** Default renderers. Override any of them, or add types, through the `renderers` prop. */
const genuiRenderers: Record<GenUIWidgetType, GenUIRenderer> = {
  chart: (p, c) =>
    h(Chart, {
      ...(p as Loose),
      streaming: c.partial,
      error: c.issues.length ? issueText(c.issues) : undefined,
    }),
  stat: (p, c) => h(StatCard, { ...(p as Loose), streaming: c.partial }),
  stats: (p, c) =>
    h(
      StatCardGroup,
      null,
      ...((p.items as Loose[]) ?? []).map((item, i) => h(StatCard, { key: i, ...item })),
      c.partial ? h(StatCard, { key: "pending", label: "", streaming: true }) : null,
    ),
  comparison: (p, c) =>
    h(ComparisonTable, {
      ...(p as Loose),
      streaming: c.partial,
      onSelect: p.selectable
        ? (item: unknown) => c.onAction?.({ type: "select", widgetId: c.id, item })
        : undefined,
    }),
  form: (p, c) =>
    h(FormWidget, {
      ...(p as Loose),
      streaming: c.partial,
      onSubmit: async (values: Record<string, unknown>) => {
        await c.onAction?.({ type: "form.submit", widgetId: c.id, values })
      },
      onCancel: () => c.onAction?.({ type: "form.cancel", widgetId: c.id }),
    }),
  calculator: (p, c) =>
    h(CalculatorWidget, {
      ...(p as Loose),
      streaming: c.partial,
      onSubmit: c.onAction
        ? (values: Record<string, number>, results: Record<string, number>) =>
            c.onAction?.({ type: "calculator.submit", widgetId: c.id, values, results })
        : undefined,
    }),
  carousel: (p, c) =>
    h(CardCarousel, {
      ...(p as Loose),
      streaming: c.partial,
      onSelect: c.onAction
        ? (item: unknown) => c.onAction?.({ type: "select", widgetId: c.id, item })
        : undefined,
    }),
  map: (p, c) => h(MapPlaceholder, { ...(p as Loose), streaming: c.partial }),
  weather: (p, c) => h(WeatherCard, { ...(p as Loose), streaming: c.partial }),
  timeline: (p, c) => h(TimelineWidget, { ...(p as Loose), streaming: c.partial }),
  confirmation: (p, c) =>
    h(ConfirmationCard, {
      ...(p as Loose),
      streaming: c.partial,
      onConfirm: async () => {
        await c.onAction?.({ type: "confirm", widgetId: c.id })
      },
      onCancel: () => c.onAction?.({ type: "cancel", widgetId: c.id }),
    }),
  text: (p) => {
    const variant = p.variant ?? "body"
    return h(
      variant === "heading" ? "h3" : "p",
      {
        className: cn(
          "text-pretty",
          variant === "heading"
            ? "chatcn-text-16 text-chatcn-fg font-medium text-balance"
            : "chatcn-text-14",
          variant === "muted"
            ? "text-chatcn-fg-subtle chatcn-text-13"
            : variant === "body"
              ? "text-chatcn-fg"
              : "",
        ),
      },
      String(p.text ?? ""),
    )
  },
  button: (p, c) =>
    h(
      Button,
      {
        size: "sm",
        variant: (p.variant as Loose) ?? "outline",
        disabled: c.partial,
        className: "self-start pointer-coarse:h-11",
        onClick: () =>
          c.onAction?.({
            type: "button",
            widgetId: c.id,
            action: String(p.action ?? ""),
            payload: p.payload as Record<string, unknown> | undefined,
            // Labmoss: the words the user actually saw on the button.
            label: String(p.label ?? ""),
          }),
      },
      String(p.label ?? ""),
    ),
}

function issueText(issues: GenUIIssue[]) {
  const first = issues[0]
  if (!first) return "The spec is invalid."
  return `${first.path}: ${first.message}${issues.length > 1 ? ` (and ${issues.length - 1} more)` : ""}`
}

/** Shown for invalid or unknown widgets: what failed and where, never a blank gap or a crash. */
function GenUIError({ title, detail }: { title: string; detail: string }) {
  return h(
    "div",
    {
      role: "alert",
      "data-slot": "genui-error",
      className: "rounded-chatcn-lg bg-chatcn-inset flex items-start gap-2 px-4 py-3",
    },
    h(CircleAlertIcon, {
      "aria-hidden": true,
      className: "text-chatcn-red mt-0.5 size-4 shrink-0",
    }),
    h(
      "div",
      { className: "flex min-w-0 flex-col gap-0.5" },
      h("p", { className: "chatcn-text-13 text-chatcn-fg font-medium" }, title),
      h("p", { className: "chatcn-text-12 text-chatcn-fg-subtle font-mono break-words" }, detail),
    ),
  )
}

/** A neutral placeholder while the widget type is still arriving. Static, no shimmer. */
function GenUIPending() {
  return h(
    "div",
    {
      "aria-hidden": true,
      "data-slot": "genui-pending",
      className: "rounded-chatcn-lg bg-chatcn-card shadow-chatcn-sm flex h-40 flex-col gap-3 p-4",
    },
    h("span", { className: "bg-chatcn-fill rounded-chatcn-xs h-3 w-40" }),
    h("span", { className: "bg-chatcn-fill rounded-chatcn-xs h-2.5 w-56" }),
    h("span", { className: "bg-chatcn-fill rounded-chatcn-md mt-auto h-16 w-full" }),
  )
}

class GenUIBoundary extends React.Component<
  { children: React.ReactNode; type: string; resetKey: unknown },
  { error: Error | null; key: unknown }
> {
  state: { error: Error | null; key: unknown } = { error: null, key: this.props.resetKey }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  static getDerivedStateFromProps(
    props: { resetKey: unknown },
    state: { error: Error | null; key: unknown },
  ) {
    // A new spec gets a fresh attempt.
    return props.resetKey !== state.key ? { error: null, key: props.resetKey } : null
  }
  render() {
    if (this.state.error) {
      return h(GenUIError, {
        title: `Could not render the ${this.props.type} widget`,
        detail: this.state.error.message,
      })
    }
    return this.props.children
  }
}

const GAP = { sm: "gap-2", md: "gap-3", lg: "gap-4" } as const

function renderNode(
  node: GenUINode,
  context: GenUIRenderContext,
  renderers: Partial<Record<string, GenUIRenderer>>,
): React.ReactNode {
  switch (node.kind) {
    case "pending":
      return h(GenUIPending, { key: node.id })
    case "unknown":
      return h(GenUIError, {
        key: node.id,
        title: `Unknown widget "${node.type}"`,
        detail: `Supported: ${Object.keys(genuiSchemas).join(", ")}, stack.`,
      })
    case "stack": {
      const columns = node.props.columns
      return h(
        "div",
        {
          key: node.id,
          "data-slot": "genui-stack",
          className: cn(
            "flex min-w-0",
            node.props.direction === "row" ? "flex-row flex-wrap items-start" : "flex-col",
            columns && columns > 1 && "grid grid-cols-1",
            columns === 2 && "sm:grid-cols-2",
            columns === 3 && "sm:grid-cols-3",
            columns === 4 && "sm:grid-cols-2 lg:grid-cols-4",
            GAP[node.props.gap ?? "md"],
          ),
        },
        node.children.map((child) => renderNode(child, context, renderers)),
      )
    }
    case "widget": {
      const render = renderers[node.type] ?? genuiRenderers[node.type]
      const widget = render(node.props, {
        ...context,
        id: node.id,
        partial: node.partial,
        issues: node.issues,
      })
      // Charts show issues in their own frame; other widgets render what validated plus a note.
      const note =
        node.issues.length > 0 && node.type !== "chart"
          ? h(GenUIError, {
              title: `Part of this ${node.type} could not be shown`,
              detail: issueText(node.issues),
            })
          : null
      return h(GenUIBoundary, {
        key: node.id,
        type: node.type,
        resetKey: node.props,
        children: note ? h("div", { className: "flex flex-col gap-2" }, widget, note) : widget,
      })
    }
  }
}

interface GenUIProps extends Omit<React.ComponentProps<"div">, "children"> {
  /** A spec object, A2UI messages, or JSON text that may still be streaming. */
  spec: unknown
  /** More of the spec may arrive. Text input that parses completely still counts as streaming. */
  streaming?: boolean
  onAction?: GenUIActionHandler
  /** Override or add renderers by widget type. */
  renderers?: Partial<Record<string, GenUIRenderer>>
  /** Labmoss: rewrites the resolved tree before it renders (after A2UI and JSON text are read). */
  transform?: (node: GenUINode) => GenUINode
}

/**
 * Render a generative UI spec with chatcn widgets.
 *
 * ```tsx
 * <GenUI spec={part.input ?? part.rawInput} streaming={part.state === "input-streaming"} onAction={send} />
 * ```
 */
function GenUI({
  spec,
  streaming = false,
  onAction,
  renderers = {},
  transform,
  className,
  ...props
}: GenUIProps) {
  const resolved = React.useMemo(() => {
    const r = resolveGenUI(spec, { streaming })
    return transform && r.node ? { ...r, node: transform(r.node) } : r
  }, [spec, streaming, transform])
  if (!resolved.node) return null
  return h(
    "div",
    {
      "data-slot": "genui",
      "data-streaming": streaming ? "" : undefined,
      className: cn("flex min-w-0 flex-col", className),
      ...props,
    },
    renderNode(resolved.node, { streaming, onAction }, renderers),
  )
}

export type {
  A2UIComponent,
  A2UIMessage,
  GenUIAction,
  GenUIActionHandler,
  GenUIIssue,
  GenUINode,
  GenUIProps,
  GenUIRenderContext,
  GenUIRenderer,
  GenUIResolved,
  GenUISpec,
  GenUIStackSpec,
  GenUIWidgetSpec,
  GenUIWidgetType,
}
export {
  fromA2UI,
  GenUI,
  GenUIError,
  genuiJsonSchema,
  genuiRenderers,
  genuiSchemas,
  genuiSpecSchema,
  lenient as genuiLenient,
  resolveGenUI,
}
