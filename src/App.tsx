import { useEffect, useMemo, useRef, useState } from "react"
import "./App.css"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Textarea } from "@/components/ui/textarea"
import { Progress } from "@/components/ui/progress"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { cn } from "@/lib/utils"

import { ArrowUpToLine, FileUp, Loader2, RefreshCcw, Sparkles, Trash2 } from "lucide-react"

import { GlobalWorkerOptions, getDocument, type PDFDocumentProxy } from "pdfjs-dist"
import type { TextContent, TextItem } from "pdfjs-dist/types/src/display/api"
import pdfWorker from "pdfjs-dist/build/pdf.worker.mjs?url"

// 配置 pdf.js worker，使其在 Vite 环境下正常工作
if ((GlobalWorkerOptions as any).workerSrc !== pdfWorker) {
  GlobalWorkerOptions.workerSrc = pdfWorker as unknown as string
}

const PDF_SCALE = 1.3

const EN_STOP_WORDS = new Set([
  "the",
  "and",
  "of",
  "to",
  "in",
  "a",
  "an",
  "on",
  "for",
  "with",
  "is",
  "are",
  "as",
  "at",
  "by",
  "this",
  "that",
  "it",
  "from",
  "or",
  "be",
  "was",
  "were",
  "which",
  "into",
  "over",
  "under",
  "up",
  "down",
  "out",
  "about",
  "around",
  "after",
  "before",
  "then",
  "so",
  "but",
  "not",
  "no",
  "yes",
  "just",
  "only",
  "very",
  "too",
  "can",
  "could",
  "should",
  "would",
  "will",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
])

const CN_STOP_WORDS = new Set([
  "的",
  "了",
  "在",
  "和",
  "是",
  "就",
  "都",
  "而",
  "及",
  "与",
  "着",
  "又",
  "或",
  "一个",
  "没有",
  "我们",
  "你们",
  "他们",
])

interface TextLine {
  pageIndex: number
  y: number
  text: string
}

interface PageMeta {
  pageIndex: number
  width: number
  height: number
  textYMin: number
  textYMax: number
}

interface Scene {
  id: string
  index: number
  rawTitle: string
  displayTitle: string
  locationHint?: string
  pageIndex: number
  y: number
  yRatio: number
  text: string
}

interface LlmConfig {
  apiBase: string
  apiKey: string
  model: string
}

interface HighlightState {
  sceneId: string
  pageIndex: number
  yRatio: number
}

interface SceneHeaderMatch {
  kind: "cn-number" | "cn-location" | "en-header"
  locationHint?: string
}

function buildLinesFromTextContent(textContent: TextContent, pageIndex: number): {
  lines: TextLine[]
  yMin: number
  yMax: number
} {
  const lineMap = new Map<number, { y: number; textParts: string[] }>()
  let yMin = Number.POSITIVE_INFINITY
  let yMax = Number.NEGATIVE_INFINITY

  for (const item of textContent.items) {
    const textItem = item as TextItem
    if (typeof textItem.str !== "string" || !Array.isArray(textItem.transform)) {
      continue
    }

    const rawY = textItem.transform[5]
    const y = typeof rawY === "number" ? rawY : Number(rawY)
    if (!Number.isFinite(y)) continue

    const key = Math.round(y)
    let entry = lineMap.get(key)
    if (!entry) {
      entry = { y, textParts: [] }
      lineMap.set(key, entry)
    }
    entry.textParts.push(textItem.str)

    yMin = Math.min(yMin, y)
    yMax = Math.max(yMax, y)
  }

  if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
    yMin = 0
    yMax = 1
  }

  const lines: TextLine[] = Array.from(lineMap.values())
    .sort((a, b) => b.y - a.y)
    .map((entry) => ({
      pageIndex,
      y: entry.y,
      text: entry.textParts.join("").replace(/\s+/g, " ").trim(),
    }))
    .filter((line) => line.text.length > 0)

  return { lines, yMin, yMax }
}

function detectSceneHeader(text: string): SceneHeaderMatch | null {
  const trimmed = text.trim()
  if (!trimmed) return null

  const chineseNumberRe = /^第[〇零一二三四五六七八九十百千0-9]+场/
  const sceneWordRe = /(场次表|场次)/
  const cnLocationRe = /(内景|外景)[^，,。\-]*[-—－]?\s*([早中晚日夜晨黄昏白天黑夜]+)/

  if (chineseNumberRe.test(trimmed) || sceneWordRe.test(trimmed)) {
    const locationMatch = cnLocationRe.exec(trimmed)
    return { kind: "cn-number", locationHint: locationMatch?.[0] }
  }

  const cnLocationMatch = cnLocationRe.exec(trimmed)
  if (cnLocationMatch) {
    return { kind: "cn-location", locationHint: cnLocationMatch[0] }
  }

  const upper = trimmed.toUpperCase()
  const enSceneRe = /^(INT\.?|EXT\.?|INT\/EXT\.?|I\/E\.?|SCENE\s+\d+)/
  if (enSceneRe.test(upper)) {
    let locationHint: string | undefined
    const dashIdx = upper.indexOf("-")
    const head = dashIdx > 0 ? upper.slice(0, dashIdx) : upper
    const withoutPrefix = head.replace(enSceneRe, "").trim()
    if (withoutPrefix) {
      locationHint = withoutPrefix
    }
    return { kind: "en-header", locationHint }
  }

  return null
}

function deriveLocationHintFromHeader(header: string): string | undefined {
  const cnMatch = /(内景|外景)[^，,。]*/.exec(header)
  if (cnMatch) return cnMatch[0].trim()

  const dashIdx = header.indexOf("-")
  const head = dashIdx > 0 ? header.slice(0, dashIdx) : header
  const withoutNumber = head.replace(/^第[〇零一二三四五六七八九十百千0-9]+场/, "").trim()
  return withoutNumber || undefined
}

function getSnippet(text: string, maxLen: number): string {
  const trimmed = text.replace(/\s+/g, " ").trim()
  if (!trimmed) return ""
  if (trimmed.length <= maxLen) return trimmed
  return trimmed.slice(0, maxLen) + "…"
}

function buildDisplayTitle(rawTitle: string, sceneText: string, index: number, locationHint?: string): string {
  const safeTitle = rawTitle || `场次 ${index}`
  const snippet = getSnippet(sceneText, 24)
  const location = locationHint?.trim()

  if (location && snippet) {
    return `${location} · ${snippet}`
  }
  if (location) return location
  if (snippet) return `${safeTitle} · ${snippet}`
  return safeTitle
}

function extractScenesFromLines(pagesLines: TextLine[][], pageMetas: PageMeta[]): Scene[] {
  const scenes: Scene[] = []
  const allLines: TextLine[] = []
  for (const pageLines of pagesLines) {
    allLines.push(...pageLines)
  }

  let currentHeaderLine: TextLine | null = null
  let currentHeaderMatch: SceneHeaderMatch | null = null
  let collectedLines: TextLine[] = []
  let sceneIndex = 1

  const flushScene = () => {
    if (!currentHeaderLine) return

    const pageMeta = pageMetas.find((m) => m.pageIndex === currentHeaderLine!.pageIndex)
    const yMin = pageMeta?.textYMin ?? 0
    const yMax = pageMeta?.textYMax ?? 1
    const span = Math.max(1, yMax - yMin)
    const yRatioRaw = (yMax - currentHeaderLine.y) / span
    const yRatio = Math.min(0.98, Math.max(0.02, yRatioRaw))

    const text = collectedLines.map((l) => l.text).join("\n")
    const rawTitle = currentHeaderLine.text.trim()
    const locationHint = currentHeaderMatch?.locationHint ?? deriveLocationHintFromHeader(rawTitle)
    const displayTitle = buildDisplayTitle(rawTitle, text, sceneIndex, locationHint)

    scenes.push({
      id: `scene-${sceneIndex}`,
      index: sceneIndex,
      rawTitle,
      displayTitle,
      locationHint,
      pageIndex: currentHeaderLine.pageIndex,
      y: currentHeaderLine.y,
      yRatio,
      text,
    })

    sceneIndex += 1
    currentHeaderLine = null
    currentHeaderMatch = null
    collectedLines = []
  }

  for (const line of allLines) {
    const headerMatch = detectSceneHeader(line.text)

    if (headerMatch) {
      const isContinuation =
        currentHeaderLine &&
        line.pageIndex === currentHeaderLine.pageIndex &&
        Math.abs(line.y - currentHeaderLine.y) < 6

      if (currentHeaderLine && isContinuation && collectedLines.length > 0) {
        currentHeaderLine.text += " " + line.text
        collectedLines.push(line)
        continue
      }

      if (currentHeaderLine) {
        flushScene()
      }

      currentHeaderLine = { ...line }
      currentHeaderMatch = headerMatch
      collectedLines = [line]
    } else if (currentHeaderLine) {
      collectedLines.push(line)
    }
  }

  if (currentHeaderLine) {
    flushScene()
  }

  return scenes
}

function splitSentences(text: string, maxSentences: number): string[] {
  const cleaned = text.replace(/\s+/g, " ").trim()
  if (!cleaned) return []

  const parts = cleaned
    .split(/[\n。！？!?\.]/u)
    .map((s) => s.trim())
    .filter(Boolean)

  return parts.slice(0, maxSentences)
}

function extractKeywords(text: string, limit: number): string[] {
  const normalized = text
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5\s]/gu, " ")
  const rawTokens = normalized.split(/\s+/u).filter((token) => token.length > 1)

  const freq = new Map<string, number>()
  for (const token of rawTokens) {
    if (EN_STOP_WORDS.has(token)) continue
    if (CN_STOP_WORDS.has(token)) continue
    freq.set(token, (freq.get(token) ?? 0) + 1)
  }

  const sorted = Array.from(freq.entries()).sort((a, b) => b[1] - a[1])
  return sorted.slice(0, limit).map(([token]) => token)
}

function summarizeTextLocally(text: string, maxSentences: number): string {
  const sentences = splitSentences(text, maxSentences * 2)
  const picked = sentences.slice(0, maxSentences)
  const keywords = extractKeywords(text, 6)
  const summary = picked.join(" ")

  if (!summary) {
    return "暂无可用文本，无法生成摘要。"
  }

  if (keywords.length) {
    return `${summary}\n关键词：${keywords.join("、")}`
  }

  return summary
}

function summarizeSceneLocally(scene: Scene): string {
  return summarizeTextLocally(scene.text, 4)
}

function summarizeScriptLocally(scenes: Scene[]): string {
  const combined = scenes
    .slice(0, 20)
    .map((s, idx) => `【场 ${idx + 1}】${s.text}`)
    .join("\n")

  const base = summarizeTextLocally(combined, 5)
  return `总体概览（本地规则生成）：\n${base}`
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  return text.slice(0, maxLength) + "\n...(内容已截断，仅用于摘要)"
}

async function callChatCompletion(config: LlmConfig, prompt: string): Promise<string> {
  const apiBase = config.apiBase.trim().replace(/\/$/, "")
  const apiKey = config.apiKey.trim()
  const model = config.model.trim()

  if (!apiBase || !apiKey || !model) {
    throw new Error("LLM 配置不完整")
  }

  const response = await fetch(`${apiBase}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content:
            "你是一个专业的剧本阅读助手，请用简洁的中文概括剧情。保持事实准确，不要泄露未给出的后续情节。",
        },
        {
          role: "user",
          content: prompt,
        },
      ],
      temperature: 0.3,
    }),
  })

  if (!response.ok) {
    const text = await response.text().catch(() => "")
    throw new Error(`LLM HTTP ${response.status}: ${text.slice(0, 200)}`)
  }

  const data = (await response.json()) as any
  const content: unknown = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text

  if (!content || typeof content !== "string") {
    throw new Error("LLM 响应格式不符合预期")
  }

  return content.trim()
}

function App() {
  const [pdfName, setPdfName] = useState<string | null>(null)
  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null)
  const [numPages, setNumPages] = useState(0)
  const [pagesMeta, setPagesMeta] = useState<PageMeta[]>([])
  const [scenes, setScenes] = useState<Scene[]>([])

  const [isParsing, setIsParsing] = useState(false)
  const [parseProgress, setParseProgress] = useState(0)
  const [parseMessage, setParseMessage] = useState<string | null>(null)
  const [parseError, setParseError] = useState<string | null>(null)
  const [parseToken, setParseToken] = useState(0)

  const [selectedSceneId, setSelectedSceneId] = useState<string | null>(null)
  const [activeHighlight, setActiveHighlight] = useState<HighlightState | null>(null)
  const [highlightVisible, setHighlightVisible] = useState(false)

  const [overallSummary, setOverallSummary] = useState("")
  const [sceneSummaries, setSceneSummaries] = useState<Record<string, string>>({})
  const [summaryError, setSummaryError] = useState<string | null>(null)
  const [isSummarizingOverall, setIsSummarizingOverall] = useState(false)
  const [isSummarizingScenes, setIsSummarizingScenes] = useState(false)
  const [sceneSummaryProgress, setSceneSummaryProgress] = useState(0)

  const [apiBase, setApiBase] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [model, setModel] = useState("")

  const hasLlmConfig = useMemo(
    () => Boolean(apiBase.trim() && apiKey.trim() && model.trim()),
    [apiBase, apiKey, model],
  )

  const pdfDocRef = useRef<PDFDocumentProxy | null>(null)
  const parseCancelRef = useRef(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const canvasRefs = useRef<(HTMLCanvasElement | null)[]>([])
  const pageContainerRefs = useRef<(HTMLDivElement | null)[]>([])
  const highlightTimersRef = useRef<number[]>([])

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return

    if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
      setParseError("仅支持 PDF 文件，请选择剧本 PDF。")
      event.target.value = ""
      return
    }

    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      if (!result) return
      const arrayBuffer = result as ArrayBuffer
      const bytes = new Uint8Array(arrayBuffer)

      setPdfName(file.name)
      setPdfBytes(bytes)
      setScenes([])
      setPagesMeta([])
      setNumPages(0)
      setParseError(null)
      setParseMessage(null)
      setParseProgress(0)
      setOverallSummary("")
      setSceneSummaries({})
      setSelectedSceneId(null)
      setActiveHighlight(null)
      setHighlightVisible(false)
      parseCancelRef.current = false
      setParseToken((token) => token + 1)
    }
    reader.readAsArrayBuffer(file)

    // 允许重复选择同一文件
    event.target.value = ""
  }

  const handleClickUpload = () => {
    fileInputRef.current?.click()
  }

  const handleCancelParse = () => {
    parseCancelRef.current = true
  }

  const handleRetryParse = () => {
    if (!pdfBytes) return
    parseCancelRef.current = false
    setParseToken((token) => token + 1)
  }

  const handleReset = () => {
    setPdfName(null)
    setPdfBytes(null)
    setScenes([])
    setPagesMeta([])
    setNumPages(0)
    setParseError(null)
    setParseMessage(null)
    setParseProgress(0)
    setOverallSummary("")
    setSceneSummaries({})
    setSelectedSceneId(null)
    setActiveHighlight(null)
    setHighlightVisible(false)
    parseCancelRef.current = false
    if (fileInputRef.current) {
      fileInputRef.current.value = ""
    }
  }

  const handleScrollToTop = () => {
    scrollContainerRef.current?.scrollTo({ top: 0, behavior: "smooth" })
  }

  const handleSceneClick = (scene: Scene) => {
    setSelectedSceneId(scene.id)

    const container = scrollContainerRef.current
    const pageEl = pageContainerRefs.current[scene.pageIndex]
    const meta = pagesMeta[scene.pageIndex]

    if (container && pageEl && meta) {
      const pageOffsetTop = pageEl.offsetTop
      const yWithinPage = scene.yRatio * meta.height
      const targetTop = Math.max(0, pageOffsetTop + yWithinPage - 80)
      container.scrollTo({ top: targetTop, behavior: "smooth" })
    }

    setActiveHighlight({
      sceneId: scene.id,
      pageIndex: scene.pageIndex,
      yRatio: scene.yRatio,
    })
    setHighlightVisible(true)

    for (const id of highlightTimersRef.current) {
      window.clearTimeout(id)
    }
    highlightTimersRef.current = []

    const fadeTimeout = window.setTimeout(() => {
      setHighlightVisible(false)
    }, 2000)
    const clearTimeoutId = window.setTimeout(() => {
      setActiveHighlight(null)
    }, 2600)

    highlightTimersRef.current = [fadeTimeout, clearTimeoutId]
  }

  useEffect(() => {
    if (!pdfBytes) return

    let cancelled = false

    const run = async () => {
      setIsParsing(true)
      setParseError(null)
      setParseMessage("正在加载 PDF…")
      setParseProgress(0)
      parseCancelRef.current = false

      try {
        const loadingTask = getDocument({ data: pdfBytes })
        const doc = await (loadingTask as any).promise
        if (cancelled) return

        pdfDocRef.current = doc as PDFDocumentProxy
        const totalPages = (doc as PDFDocumentProxy).numPages
        setNumPages(totalPages)

        const newPagesMeta: PageMeta[] = []
        const pagesLines: TextLine[][] = []

        for (let pageIndex = 0; pageIndex < totalPages; pageIndex++) {
          if (parseCancelRef.current) {
            setParseMessage("解析已中断，可点击“重新解析”重试。")
            break
          }

          setParseMessage(`逐页解析中：第 ${pageIndex + 1} / ${totalPages} 页`)

          const page = await (doc as PDFDocumentProxy).getPage(pageIndex + 1)
          const viewport = page.getViewport({ scale: PDF_SCALE })
          const textContent = (await page.getTextContent()) as TextContent
          const { lines, yMin, yMax } = buildLinesFromTextContent(textContent, pageIndex)

          newPagesMeta.push({
            pageIndex,
            width: viewport.width,
            height: viewport.height,
            textYMin: yMin,
            textYMax: yMax,
          })
          pagesLines.push(lines)

          setParseProgress(Math.round(((pageIndex + 1) / totalPages) * 100))
        }

        if (parseCancelRef.current) {
          setIsParsing(false)
          return
        }

        setPagesMeta(newPagesMeta)
        const extractedScenes = extractScenesFromLines(pagesLines, newPagesMeta)
        setScenes(extractedScenes)
        setParseMessage(`解析完成，识别到 ${extractedScenes.length} 个场次。`)
      } catch (error) {
        console.error(error)
        if (!cancelled) {
          setParseError("解析 PDF 过程出错，请确认文件是否为可复制文本的剧本 PDF。")
          setParseMessage(null)
        }
      } finally {
        if (!cancelled) {
          setIsParsing(false)
        }
      }
    }

    void run()

    return () => {
      cancelled = true
      parseCancelRef.current = true
    }
  }, [pdfBytes, parseToken])

  useEffect(() => {
    const doc = pdfDocRef.current
    if (!doc || !numPages) return

    let cancelled = false

    const renderPages = async () => {
      for (let pageIndex = 0; pageIndex < numPages; pageIndex++) {
        if (cancelled) break

        const canvas = canvasRefs.current[pageIndex]
        const container = pageContainerRefs.current[pageIndex]
        if (!canvas || !container) continue

        const context = canvas.getContext("2d")
        if (!context) continue

        const page = await doc.getPage(pageIndex + 1)
        const viewport = page.getViewport({ scale: PDF_SCALE })

        canvas.width = viewport.width
        canvas.height = viewport.height
        container.style.height = `${viewport.height}px`

        const renderTask = page.render({
          canvas,
          canvasContext: context,
          viewport,
        })

        await renderTask.promise
      }
    }

    void renderPages()

    return () => {
      cancelled = true
    }
  }, [numPages, pagesMeta])

  const handleGenerateOverallSummary = async () => {
    if (!scenes.length) {
      setSummaryError("请先上传并解析剧本，然后再生成摘要。")
      return
    }

    setSummaryError(null)
    setIsSummarizingOverall(true)

    try {
      const combined = scenes
        .slice(0, 30)
        .map((s, idx) => `【场 ${idx + 1}】${s.text}`)
        .join("\n")

      if (hasLlmConfig) {
        try {
          const config: LlmConfig = { apiBase, apiKey, model }
          const prompt =
            "请根据以下剧本文本，用 2-4 句话概述整个故事主线和整体风格，并尽量保持简洁清晰。" +
            "\n\n" +
            truncateText(combined, 8000)

          const result = await callChatCompletion(config, prompt)
          setOverallSummary(result)
          return
        } catch (error) {
          console.warn("LLM 总体摘要失败，回退到本地摘要。", error)
        }
      }

      const local = summarizeScriptLocally(scenes)
      setOverallSummary(local)
    } finally {
      setIsSummarizingOverall(false)
    }
  }

  const handleGenerateSceneSummaries = async () => {
    if (!scenes.length) {
      setSummaryError("请先上传并解析剧本，然后再生成摘要。")
      return
    }

    setSummaryError(null)
    setIsSummarizingScenes(true)
    setSceneSummaryProgress(0)

    const total = scenes.length
    const newSummaries: Record<string, string> = {}

    try {
      if (hasLlmConfig) {
        const config: LlmConfig = { apiBase, apiKey, model }
        const maxConcurrency = Math.min(3, total)
        let currentIndex = 0

        const worker = async () => {
          while (true) {
            const index = currentIndex
            if (index >= total) break
            currentIndex += 1

            const scene = scenes[index]
            const prompt =
              "下面是一场电影/电视剧剧本中的场次内容。" +
              "请用 2-4 句中文总结该场的主要情节、情绪或冲突，不要剧透未给出的后续场次。" +
              "\n\n" +
              truncateText(scene.text, 4000)

            try {
              const result = await callChatCompletion(config, prompt)
              newSummaries[scene.id] = result
            } catch (error) {
              console.warn("LLM 分场摘要失败，改用本地规则。", error)
              newSummaries[scene.id] = summarizeSceneLocally(scene)
            } finally {
              const doneCount = Object.keys(newSummaries).length
              setSceneSummaryProgress(Math.round((doneCount / total) * 100))
            }
          }
        }

        const workers: Promise<void>[] = []
        for (let i = 0; i < maxConcurrency; i++) {
          workers.push(worker())
        }
        await Promise.all(workers)
      } else {
        scenes.forEach((scene, index) => {
          newSummaries[scene.id] = summarizeSceneLocally(scene)
          setSceneSummaryProgress(Math.round(((index + 1) / total) * 100))
        })
      }

      setSceneSummaries(newSummaries)
    } catch (error) {
      console.error(error)
      setSummaryError("生成分场摘要过程中出现错误。")
    } finally {
      setIsSummarizingScenes(false)
    }
  }

  const hasPdf = Boolean(pdfBytes)

  return (
    <div className="flex h-screen flex-col bg-slate-50">
      <header className="flex items-center justify-between border-b bg-white px-4 py-2">
        <div className="flex flex-col">
          <span className="text-sm font-semibold">剧本阅读器 · MVP</span>
          <span className="text-xs text-muted-foreground">
            上传 PDF 剧本，自动拆分场次并生成总体与分场摘要
          </span>
        </div>
        <div className="flex items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept="application/pdf"
            className="hidden"
            onChange={handleFileChange}
          />
          <Button variant="outline" size="sm" onClick={handleClickUpload}>
            <FileUp className="mr-2 h-4 w-4" />
            上传 PDF
          </Button>
          {pdfName && (
            <span className="max-w-xs truncate text-xs text-muted-foreground">{pdfName}</span>
          )}
          {hasPdf && (
            <Button
              variant="ghost"
              size="icon"
              className="ml-1"
              onClick={handleReset}
              title="清空当前剧本"
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          )}
        </div>
      </header>

      {(parseError || parseMessage) && (
        <div className="px-4 pt-3">
          <Alert variant={parseError ? "destructive" : "default"}>
            <AlertTitle className="flex items-center gap-2 text-sm">
              {isParsing && <Loader2 className="h-4 w-4 animate-spin" />}
              <span>{parseError ? "解析出错" : "解析状态"}</span>
            </AlertTitle>
            <AlertDescription className="space-y-2 text-xs">
              {parseError && <p>{parseError}</p>}
              {parseMessage && <p>{parseMessage}</p>}
              {(isParsing || hasPdf) && (
                <div className="space-y-1">
                  <Progress value={parseProgress} className="h-1" />
                  <div className="flex items-center gap-2">
                    <p className="text-[11px] text-muted-foreground">
                      {isParsing ? "解析中…" : "解析进度"} {parseProgress}%
                    </p>
                    {isParsing && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        onClick={handleCancelParse}
                      >
                        <RefreshCcw className="mr-1 h-3 w-3" /> 中断解析
                      </Button>
                    )}
                    {!isParsing && hasPdf && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        onClick={handleRetryParse}
                      >
                        <RefreshCcw className="mr-1 h-3 w-3" /> 重新解析
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </AlertDescription>
          </Alert>
        </div>
      )}

      {summaryError && (
        <div className="px-4 pt-2">
          <Alert variant="destructive">
            <AlertTitle className="text-xs">摘要生成失败</AlertTitle>
            <AlertDescription className="text-xs">{summaryError}</AlertDescription>
          </Alert>
        </div>
      )}

      <main className="flex min-h-0 flex-1 overflow-hidden">
        <aside className="hidden w-72 flex-shrink-0 flex-col border-r bg-slate-50/80 p-3 md:flex">
          <div className="mb-2 flex items-center justify-between">
            <div>
              <div className="text-sm font-semibold">场次目录</div>
              <div className="text-xs text-muted-foreground">
                {scenes.length ? `共 ${scenes.length} 场` : "等待解析剧本场次"}
              </div>
            </div>
            {hasPdf && (
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                onClick={handleScrollToTop}
                title="回到顶部"
              >
                <ArrowUpToLine className="h-4 w-4" />
              </Button>
            )}
          </div>
          <ScrollArea className="mt-1 flex-1 rounded-md border bg-white">
            <div className="p-2">
              {!scenes.length && (
                <p className="text-xs text-muted-foreground">
                  解析到的场次会出现在这里，点击可跳转到 PDF 对应位置。
                </p>
              )}
              {scenes.map((scene) => (
                <button
                  key={scene.id}
                  type="button"
                  onClick={() => handleSceneClick(scene)}
                  className={cn(
                    "mb-1 w-full rounded-md border px-2 py-2 text-left text-xs transition-colors hover:bg-slate-50",
                    selectedSceneId === scene.id && "border-sky-500 bg-sky-50",
                  )}
                >
                  <div className="flex items-center justify-between text-[11px] text-slate-500">
                    <span>场 {scene.index}</span>
                    <span>第 {scene.pageIndex + 1} 页</span>
                  </div>
                  <div className="mt-0.5 text-sm font-medium leading-snug overflow-hidden text-ellipsis">
                    {scene.displayTitle}
                  </div>
                </button>
              ))}
            </div>
          </ScrollArea>
        </aside>

        <section className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between px-4 pb-1 pt-3">
            <div>
              <div className="text-sm font-semibold">PDF 阅读器</div>
              <div className="text-xs text-muted-foreground">
                {hasPdf
                  ? `${numPages} 页 · ${scenes.length} 场`
                  : "上传 PDF 后将在此处显示剧本内容"}
              </div>
            </div>
          </div>
          <Separator />
          <div
            ref={scrollContainerRef}
            className="flex-1 overflow-auto bg-slate-100 px-4 py-4"
          >
            {!hasPdf && (
              <div className="flex h-full items-center justify-center">
                <Card className="max-w-md">
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2 text-base">
                      <FileUp className="h-5 w-5" />
                      上传剧本 PDF
                    </CardTitle>
                    <CardDescription className="text-xs">
                      支持普通文本 PDF 剧本。上传后系统会自动解析文本层，尝试识别场次并建立跳转锚点。
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3 text-xs text-muted-foreground">
                    <p>
                      推荐优先使用包含文字层的 PDF。如为扫描版图片 PDF，本工具无法准确识别场次。
                    </p>
                    <Button variant="outline" size="sm" onClick={handleClickUpload}>
                      <FileUp className="mr-2 h-4 w-4" />
                      选择 PDF 文件
                    </Button>
                  </CardContent>
                </Card>
              </div>
            )}

            {hasPdf && (
              <div className="mx-auto max-w-4xl">
                {Array.from({ length: numPages }).map((_, pageIndex) => {
                  const meta = pagesMeta.find((m) => m.pageIndex === pageIndex)
                  const highlightForPage =
                    activeHighlight && activeHighlight.pageIndex === pageIndex
                      ? activeHighlight
                      : null
                  const highlightTop =
                    highlightForPage && meta ? highlightForPage.yRatio * meta.height : null

                  return (
                    <div
                      key={pageIndex}
                      ref={(el) => {
                        pageContainerRefs.current[pageIndex] = el
                      }}
                      className="relative mb-4 overflow-hidden rounded-md border bg-white shadow-sm"
                    >
                      <canvas
                        ref={(el) => {
                          canvasRefs.current[pageIndex] = el
                        }}
                        className="block w-full bg-slate-50"
                      />
                      {highlightTop != null && (
                        <div
                          className={cn(
                            "pointer-events-none absolute left-0 right-0 px-2 transition-opacity duration-700",
                            highlightVisible ? "opacity-100" : "opacity-0",
                          )}
                          style={{ top: `${highlightTop}px` }}
                        >
                          <div className="h-10 rounded-md bg-yellow-200/60 backdrop-blur-sm" />
                        </div>
                      )}
                      <div className="pointer-events-none absolute left-2 top-2 rounded bg-slate-900/60 px-2 py-0.5 text-[11px] font-medium text-white">
                        第 {pageIndex + 1} 页
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </section>

        <aside className="hidden w-80 flex-shrink-0 flex-col border-l bg-white/90 p-3 lg:flex">
          <div className="mb-2 flex items-center justify-between">
            <div>
              <div className="flex items-center gap-1 text-sm font-semibold">
                <Sparkles className="h-4 w-4 text-amber-500" />
                AI 总结
              </div>
              <div className="text-xs text-muted-foreground">生成总体与分场剧情摘要</div>
            </div>
          </div>

          <Card className="mb-3 flex-1">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm">摘要生成</CardTitle>
              <CardDescription className="text-xs">
                默认使用本地规则进行摘要；如配置了 LLM，将优先调用模型，失败时自动回退。
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={isSummarizingOverall || !scenes.length}
                  onClick={handleGenerateOverallSummary}
                >
                  {isSummarizingOverall && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  生成总体总结
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isSummarizingScenes || !scenes.length}
                  onClick={handleGenerateSceneSummaries}
                >
                  {isSummarizingScenes && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  生成分场总结
                </Button>
                {hasLlmConfig && (
                  <span className="flex items-center gap-1 text-[11px] text-emerald-700">
                    <Sparkles className="h-3 w-3" /> 已配置 LLM，将优先使用模型
                  </span>
                )}
              </div>

              {isSummarizingScenes && (
                <div className="space-y-1">
                  <Progress value={sceneSummaryProgress} className="h-1" />
                  <p className="text-[11px] text-muted-foreground">
                    分场摘要生成中：{sceneSummaryProgress}%
                  </p>
                </div>
              )}

              <Tabs defaultValue="overall" className="w-full pt-1">
                <TabsList className="grid w-full grid-cols-2">
                  <TabsTrigger value="overall">总体</TabsTrigger>
                  <TabsTrigger value="scenes">分场</TabsTrigger>
                </TabsList>
                <TabsContent value="overall" className="mt-3">
                  <Textarea
                    className="h-40 resize-none text-xs"
                    value={overallSummary}
                    readOnly
                    placeholder="点击上方“生成总体总结”按钮后，结果会显示在这里。"
                  />
                </TabsContent>
                <TabsContent value="scenes" className="mt-3">
                  <ScrollArea className="h-56 rounded-md border bg-slate-50">
                    <div className="space-y-2 p-2">
                      {!scenes.length && (
                        <p className="text-xs text-muted-foreground">
                          暂无场次，请先上传并解析剧本。
                        </p>
                      )}
                      {scenes.map((scene) => (
                        <div
                          key={scene.id}
                          className="rounded-md bg-white p-2 text-xs shadow-sm"
                        >
                          <div className="flex items-center justify-between text-[11px] text-slate-500">
                            <span>场 {scene.index}</span>
                            <span>第 {scene.pageIndex + 1} 页</span>
                          </div>
                          <div className="mt-0.5 text-[13px] font-medium">
                            {scene.displayTitle}
                          </div>
                          <div className="mt-1 whitespace-pre-wrap text-[11px] text-slate-700">
                            {sceneSummaries[scene.id] ??
                              "尚未生成该场摘要，点击“生成分场总结”后自动填充。"}
                          </div>
                        </div>
                      ))}
                    </div>
                  </ScrollArea>
                </TabsContent>
              </Tabs>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">LLM 设置（可选）</CardTitle>
              <CardDescription className="text-xs">
                填写后将优先使用真实模型进行总结，密钥仅保存在当前浏览器会话内存中。
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-2 text-xs">
              <div className="space-y-1">
                <Label htmlFor="api-base" className="text-[11px]">
                  API Base
                </Label>
                <Input
                  id="api-base"
                  placeholder="例如：https://api.openai.com/v1 或内部代理地址"
                  value={apiBase}
                  onChange={(event) => setApiBase(event.target.value)}
                  className="h-7 text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="model" className="text-[11px]">
                  模型名称
                </Label>
                <Input
                  id="model"
                  placeholder="例如：gpt-4.1，doubao-1.5-pro-32k-250115"
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  className="h-7 text-xs"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="api-key" className="text-[11px]">
                  API Key
                </Label>
                <Input
                  id="api-key"
                  type="password"
                  placeholder="仅在浏览器内存中使用，不会持久化存储"
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                  className="h-7 text-xs"
                />
                <p className="text-[11px] text-muted-foreground">
                  若不填写，将始终使用本地规则生成摘要。
                </p>
              </div>
            </CardContent>
          </Card>
        </aside>
      </main>
    </div>
  )
}

export default App
