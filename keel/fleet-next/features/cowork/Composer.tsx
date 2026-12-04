"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon, IconButton } from "@/components/icons";
import { Button } from "@/components/ui";
import { bridge, errMessage, SLASH_COMMANDS } from "@/lib/api";
import type { Notice, FileNode } from "@/lib/types";
import { textOf } from "./shared";
import s from "./cowork.module.css";

export type ComposerMode = "build" | "plan" | "autopilot" | "acceptEdits";

export const COMPOSER_MODES: Array<{ value: ComposerMode; label: string }> = [
  { value: "build", label: "Build" },
  { value: "plan", label: "Plan" },
  { value: "autopilot", label: "Auto-accept edits" },
  { value: "acceptEdits", label: "Accept edits" },
];

export interface UploadedFile { id: string; name: string; }

type ChipStatus = "pending" | "uploading" | "done" | "failed";

interface Chip {
  id: number;
  file: File;
  status: ChipStatus;
  libraryId?: string;
  libraryName?: string;
  error?: string;
  /** Percent of bytes actually sent, reported by XMLHttpRequest. */
  progress?: number;
}

const STATUS_LABEL: Record<ChipStatus, string> = {
  pending: "Pending", uploading: "Uploading…", done: "In library", failed: "Failed",
};
const STATUS_CLASS: Record<ChipStatus, string> = {
  pending: s.status_pending, uploading: s.status_uploading,
  done: s.status_done, failed: s.status_failed,
};

// The bridge reads this JSON body with a 6 MB limit.
const MAX_BODY_BYTES = 6_000_000;
// Only zip archives are accepted as file attachments; no folders or loose text files.
const ZIP_EXT = /\.zip$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

// Structural types for the browser-native Web Speech API.
interface SpeechAlternativeLike { transcript: string; }
interface SpeechResultLike { isFinal: boolean; 0?: SpeechAlternativeLike; }
interface SpeechResultListLike { length: number; [index: number]: SpeechResultLike | undefined; }
interface SpeechResultEventLike { resultIndex: number; results: SpeechResultListLike; }
interface SpeechErrorEventLike { error: string; }
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: SpeechResultEventLike) => void) | null;
  onerror: ((event: SpeechErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;
type DictationState = "idle" | "listening" | "processing" | "stopped" | "error";

// @file completion types
interface FileMention {
  path: string;
  name: string;
  type: "file" | "folder";
  depth: number;
}

function getSpeechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

function dictationErrorMessage(code: string): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
    case "permission-denied":
      return "Microphone permission was denied. Allow microphone access for this page in your browser settings, then try again.";
    case "no-speech":
      return "No speech was detected. Try again and speak clearly into your microphone.";
    case "audio-capture":
      return "No microphone was found or it could not be used. Check your device and try again.";
    case "network":
      return "Speech recognition could not reach its service. Check your connection and try again.";
    case "aborted":
      return "Dictation was cancelled before a transcript was produced.";
    default:
      return `Dictation failed${code ? ` (${code})` : ""}. Nothing was inserted into your draft.`;
  }
}

function MicIcon({ size = 17 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="keel-icon">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M9 21h6" />
    </svg>
  );
}

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function readTextFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsText(file);
  });
}

/** POST the real library body with XHR so upload progress is measured from
 *  bytes actually sent. A percentage is only shown when the browser reports a
 *  computable total; server confirmation still decides the final state. */
function postLibrary(payload: Record<string, string>, onProgress: (percent: number) => void): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/bridge/library");
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.max(0, Math.min(99, Math.round((event.loaded / event.total) * 100))));
      }
    };
    xhr.onload = () => {
      let body: unknown = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* non-JSON error body */ }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(errMessage(body) !== "Request failed" ? errMessage(body) : `Upload failed (HTTP ${xhr.status}).`));
        return;
      }
      resolve(body);
    };
    xhr.onerror = () => reject(new Error("Upload failed — the local backend could not be reached."));
    xhr.onabort = () => reject(new Error("Upload was cancelled."));
    xhr.send(JSON.stringify(payload));
  });
}

async function buildUploadPayload(file: File, botId: string): Promise<Record<string, string>> {
  // Only zip archives may be attached; no folders or loose text files.
  if (!ZIP_EXT.test(file.name)) {
    throw new Error("Only .zip files can be attached. Select a zip archive instead.");
  }
  const dataUrl = await readDataUrl(file);
  const comma = dataUrl.indexOf(",");
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  if (base64.length + file.name.length + botId.length + 256 > MAX_BODY_BYTES) {
    throw new Error("Zip file is too large for the local backend's 6 MB request limit (base64 adds about 33%).");
  }
  return { filename: file.name, bot_id: botId, content_base64: base64, mime: "application/zip" };
}

export interface ComposerProps {
  botId: string | null;
  busy: boolean;
  onSend: (text: string, uploaded: UploadedFile[], targetBotId: string) => Promise<boolean>;
  ensureBot: () => Promise<string | null>;
  onStop: () => void;
  mode: ComposerMode;
  onModeChange: (m: ComposerMode) => void;
  modelLabel?: string;
  providerLabel?: string;
  /** Offline model ids reported by the local backend's provider catalog. */
  models?: string[];
  modelSaving?: boolean;
  onModelChange?: (model: string) => void;
  error?: string | null;
  onRetry?: () => void;
  seed?: { text: string; nonce: number };
  focusSignal?: number;
  large?: boolean;
  placeholder?: string;
  notify: (message: string, kind?: Notice["kind"]) => void;
  /** Available files for @ completion */
  availableFiles?: FileNode[];
  /** Current project ID for file context */
  projectId?: string | null;
  /** Callback when @file is inserted */
  onFileMention?: (path: string) => void;
}

const draftKey = (id: string | null) => `keel-draft:${String(id ?? "home")}`;

function readDraft(id: string | null): string {
  try { return localStorage.getItem(draftKey(id)) ?? ""; } catch { return ""; }
}

/** Flatten file tree for @ completion */
function flattenFiles(nodes: FileNode[], prefix = ""): FileMention[] {
  const result: FileMention[] = [];
  for (const node of nodes) {
    const path = prefix ? `${prefix}/${node.name}` : node.name;
    const depth = prefix.split("/").filter(Boolean).length;
    if (node.type === "file" || node.type === "dir" || node.type === "folder") {
      result.push({
        path,
        name: node.name,
        type: node.type === "file" ? "file" : "folder",
        depth,
      });
    }
    if (node.children?.length) {
      result.push(...flattenFiles(node.children, path));
    }
  }
  return result;
}

export default function Composer({
  botId, busy, onSend, ensureBot, onStop, mode, onModeChange, modelLabel, providerLabel,
  models, modelSaving, onModelChange,
  error, onRetry, seed, focusSignal, large, placeholder, notify,
  availableFiles = [],
  projectId,
  onFileMention,
}: ComposerProps) {
  // Initialise from storage during render (the Cowork parent keys this
  // component by session). An effect-based hydration raced the persist effect
  // under React StrictMode and silently erased the draft on remount.
  const [text, setText] = useState(() => readDraft(botId));
  const [chips, setChips] = useState<Chip[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [sending, setSending] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const chipSeq = useRef(0);
  const chipsRef = useRef<Chip[]>([]);
  const sendingRef = useRef(false);

  // Dictation support
  const [dictationSupported, setDictationSupported] = useState<boolean | null>(null);
  const [dictationState, setDictationState] = useState<DictationState>("idle");
  const [dictationMessage, setDictationMessage] = useState("");
  const ctorRef = useRef<SpeechRecognitionConstructor | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const cursorRef = useRef<{ start: number; end: number } | null>(null);
  const finalizedRef = useRef(false);
  const insertedRef = useRef(false);
  const tearingDownRef = useRef(false);
  const dictationStateRef = useRef<DictationState>("idle");
  const textRef = useRef(text);

  // @file completion
  const [fileMentions, setFileMentions] = useState<FileMention[]>([]);
  const [showFilePicker, setShowFilePicker] = useState(false);
  const [fileFilter, setFileFilter] = useState("");
  const [fileActiveIndex, setFileActiveIndex] = useState(0);
  const fileAnchorRef = useRef<{ start: number; end: number } | null>(null);
  const fileMentionsRef = useRef<FileMention[]>([]);
  fileMentionsRef.current = fileMentions;

  const setDictation = useCallback((next: DictationState, message: string) => {
    dictationStateRef.current = next;
    setDictationState(next);
    setDictationMessage(message);
  }, []);

  const setChipsList = useCallback((next: Chip[]) => {
    chipsRef.current = next;
    setChips(next);
  }, []);

  const patchChip = useCallback((id: number, patch: Partial<Chip>) => {
    setChipsList(chipsRef.current.map((c) => c.id === id ? { ...c, ...patch } : c));
  }, [setChipsList]);

  useEffect(() => {
    try {
      if (text) localStorage.setItem(draftKey(botId), text);
      else localStorage.removeItem(draftKey(botId));
    } catch { /* storage disabled */ }
  }, [text, botId]);

  const resize = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, large ? 320 : 220)}px`;
  }, [large]);

  useEffect(() => { resize(); }, [text, resize]);

  useEffect(() => {
    if (seed && seed.nonce > 0) {
      setText(seed.text);
      setSlashDismissed(false);
      setShowFilePicker(false);
      requestAnimationFrame(() => { taRef.current?.focus(); resize(); });
    }
  }, [seed?.nonce]);

  useEffect(() => {
    if (focusSignal && focusSignal > 0) taRef.current?.focus();
  }, [focusSignal]);

  useEffect(() => { textRef.current = text; }, [text]);

  useEffect(() => {
    const ctor = getSpeechRecognitionConstructor();
    ctorRef.current = ctor;
    setDictationSupported(Boolean(ctor));
  }, []);

  useEffect(() => () => {
    tearingDownRef.current = true;
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onstart = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try { rec.abort(); } catch { /* already ended */ }
    }
    cursorRef.current = null;
  }, [botId]);

  // Build file mentions from available files
  useEffect(() => {
    if (availableFiles.length > 0) {
      setFileMentions(flattenFiles(availableFiles));
    }
  }, [availableFiles]);

  /** Insert recognized words into the existing draft at the caret captured
   *  when dictation started. Sending is deliberately not part of this path. */
  const insertTranscript = useCallback((transcript: string) => {
    const ta = taRef.current;
    const current = ta?.value ?? textRef.current;
    const cursor = cursorRef.current;
    const start = Math.min(Math.max(cursor?.start ?? current.length, 0), current.length);
    const end = Math.min(Math.max(cursor?.end ?? start, start), current.length);
    const before = current.slice(0, start);
    const after = current.slice(end);
    const needsSpace = before.length > 0 && !/\s$/.test(before) && !/^\s/.test(transcript);
    const insertion = `${needsSpace ? " " : ""}${transcript}`;
    const next = before + insertion + after;
    textRef.current = next;
    setText(next);
    setSlashDismissed(false);
    setShowFilePicker(false);
    const caret = before.length + insertion.length;
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(caret, caret);
      resize();
    });
  }, [resize]);

  const startDictation = useCallback(() => {
    const Ctor = ctorRef.current;
    if (!Ctor || recognitionRef.current) return;

    const ta = taRef.current;
    cursorRef.current = {
      start: ta?.selectionStart ?? textRef.current.length,
      end: ta?.selectionEnd ?? ta?.selectionStart ?? textRef.current.length,
    };
    finalizedRef.current = false;
    insertedRef.current = false;
    tearingDownRef.current = false;

    let recognition: SpeechRecognitionLike;
    try {
      recognition = new Ctor();
      recognition.lang = typeof navigator !== "undefined" && navigator.language ? navigator.language : "en-US";
      recognition.continuous = false;
      recognition.interimResults = false;
      recognition.maxAlternatives = 1;
    } catch {
      setDictation("error", "Dictation could not start in this browser.");
      return;
    }

    recognition.onstart = () => {
      if (tearingDownRef.current) return;
      setDictation("listening", "Listening… speak now. Press Stop dictation when you are done.");
    };

    recognition.onresult = (event) => {
      if (tearingDownRef.current || finalizedRef.current) return;
      let transcript = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result?.isFinal) transcript += result[0]?.transcript ?? "";
      }
      const words = transcript.trim();
      finalizedRef.current = true;
      if (words) {
        insertTranscript(words);
        insertedRef.current = true;
        setDictation("processing", "Transcript received — adding it to your draft…");
      } else {
        setDictation("stopped", "Dictation stopped — no words were recognized.");
      }
      try { recognition.stop(); } catch { /* the browser will still emit end */ }
    };

    recognition.onerror = (event) => {
      if (tearingDownRef.current) return;
      finalizedRef.current = true;
      recognitionRef.current = null;
      const message = dictationErrorMessage(String(event?.error ?? ""));
      setDictation("error", message);
      notify(message, "error");
    };

    recognition.onend = () => {
      if (tearingDownRef.current) return;
      recognitionRef.current = null;
      if (dictationStateRef.current === "error") return;
      setDictation(
        "stopped",
        insertedRef.current
          ? "Dictation stopped — transcript inserted at the cursor. Nothing was sent."
          : "Dictation stopped — no transcript was inserted.",
      );
    };

    recognitionRef.current = recognition;
    try {
      recognition.start();
    } catch (err) {
      recognitionRef.current = null;
      finalizedRef.current = true;
      const message = `Dictation could not start: ${errMessage(err)}`;
      setDictation("error", message);
      notify(message, "error");
    }
  }, [insertTranscript, notify, setDictation]);

  const stopDictation = useCallback(() => {
    const rec = recognitionRef.current;
    if (!rec) return;
    setDictation("processing", "Stopping dictation…");
    try {
      rec.stop();
    } catch {
      recognitionRef.current = null;
      setDictation("stopped", "Dictation stopped — no transcript was inserted.");
    }
  }, [setDictation]);

  const toggleDictation = useCallback(() => {
    if (!ctorRef.current) return;
    if (recognitionRef.current) stopDictation();
    else startDictation();
  }, [startDictation, stopDictation]);

  const addFiles = useCallback((list: FileList | File[] | null) => {
    if (!list) return;
    const files = Array.from(list).filter((f): f is File => f instanceof File);
    if (!files.length) return;
    setChipsList([
      ...chipsRef.current,
      ...files.map((file) => ({ id: ++chipSeq.current, file, status: "pending" as ChipStatus })),
    ]);
    setUploadError(null);
    notify(`${files.length} file${files.length === 1 ? "" : "s"} selected — uploaded to the library when you send.`, "info");
  }, [notify, setChipsList]);

  // Handle image paste - convert to base64 data URL for inline display
  const handleImagePaste = useCallback(async (files: FileList) => {
    const images = Array.from(files).filter((f) => IMAGE_EXT.test(f.name) || f.type.startsWith("image/"));
    if (!images.length) return false;

    for (const file of images) {
      try {
        const dataUrl = await readDataUrl(file);
        // Insert as markdown image with data URL (or upload to library)
        const markdown = `![${file.name}](${dataUrl})`;
        const ta = taRef.current;
        const current = ta?.value ?? textRef.current;
        const start = ta?.selectionStart ?? current.length;
        const end = ta?.selectionEnd ?? start;
        const before = current.slice(0, start);
        const after = current.slice(end);
        const next = before + (before.length > 0 && !/\s$/.test(before) ? " " : "") + markdown + (after.length > 0 && !/^\s/.test(after) ? " " : "") + after;
        textRef.current = next;
        setText(next);
        setSlashDismissed(false);
        setShowFilePicker(false);
        notify(`Pasted image: ${file.name}`, "info");
      } catch {
        notify(`Failed to paste image: ${file.name}`, "error");
      }
    }
    return true;
  }, [notify]);

  const slashQuery = text.startsWith("/") && !/\s/.test(text) ? text.slice(1).toLowerCase() : null;
  const slashMatches = useMemo(
    () => slashQuery === null || slashDismissed ? [] : SLASH_COMMANDS.filter((c) => c.name.toLowerCase().includes(slashQuery)).slice(0, 7),
    [slashQuery, slashDismissed],
  );

  // @file completion - find @mention at cursor
  const fileQuery = useMemo(() => {
    const ta = taRef.current;
    const cursorPos = ta?.selectionStart ?? textRef.current.length;
    const beforeCursor = textRef.current.slice(0, cursorPos);
    const atMatch = beforeCursor.match(/@([^\s@]{0,50})$/);
    if (!atMatch) return null;
    return atMatch[1].toLowerCase();
  }, [text]);

  const fileMatches = useMemo(() => {
    if (!fileQuery || showFilePicker === false) return [];
    return fileMentionsRef.current
      .filter((f) => f.path.toLowerCase().includes(fileQuery) || f.name.toLowerCase().includes(fileQuery))
      .slice(0, 10);
  }, [fileQuery, showFilePicker]);

  const insertCommand = (usage: string) => {
    setText(`${usage} `);
    setSlashDismissed(false);
    setShowFilePicker(false);
    taRef.current?.focus();
  };

  const insertFileMention = (mention: FileMention) => {
    const ta = taRef.current;
    const current = ta?.value ?? textRef.current;
    const cursorPos = ta?.selectionStart ?? current.length;
    const beforeCursor = current.slice(0, cursorPos);
    const atMatch = beforeCursor.match(/@([^\s@]{0,50})$/);
    if (!atMatch) return;

    const start = cursorPos - atMatch[0].length;
    const end = cursorPos;
    const before = current.slice(0, start);
    const after = current.slice(end);
    const insertion = `@${mention.path}`;
    const next = before + insertion + (after.length > 0 && !/^\s/.test(after) ? " " : "") + after;
    textRef.current = next;
    setText(next);
    setShowFilePicker(false);
    setFileFilter("");
    setFileActiveIndex(0);
    onFileMention?.(mention.path);
    requestAnimationFrame(() => {
      taRef.current?.focus();
      const newPos = start + insertion.length + (after.length > 0 && !/^\s/.test(after) ? 1 : 0);
      taRef.current?.setSelectionRange(newPos, newPos);
      resize();
    });
  };

  const resolveBot = useCallback(async (): Promise<string | null> => botId ?? await ensureBot(), [botId, ensureBot]);

  /** Upload one real file. State changes only after the bridge responds. */
  const uploadOne = useCallback(async (chip: Chip, targetBotId: string): Promise<UploadedFile | null> => {
    patchChip(chip.id, { status: "uploading", error: undefined, progress: undefined });
    try {
      const payload = await buildUploadPayload(chip.file, targetBotId);
      const response = await postLibrary(payload, (percent) => patchChip(chip.id, { progress: percent }));
      const record = (response && typeof response === "object" ? ((response as Record<string, unknown>).file ?? response) : null) as Record<string, unknown> | null;
      const id = textOf(record?.id);
      if (!id) throw new Error("The bridge did not return a library file id.");
      const name = textOf(record?.name) || chip.file.name;
      patchChip(chip.id, { status: "done", libraryId: id, libraryName: name, progress: 100 });
      return { id, name };
    } catch (err) {
      patchChip(chip.id, { status: "failed", error: errMessage(err), progress: undefined });
      return null;
    }
  }, [patchChip]);

  const retryChip = useCallback(async (chip: Chip) => {
    if (chip.status === "uploading") return;
    const target = await resolveBot();
    if (!target) { setUploadError("No task is available — the file was not uploaded."); return; }
    setUploadError(null);
    await uploadOne(chip, target);
  }, [resolveBot, uploadOne]);

  const submit = async () => {
    const value = text.trim();
    if (!value || busy || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setUploadError(null);
    try {
      const target = await resolveBot();
      if (!target) {
        setUploadError("Could not create a task — nothing was uploaded or sent.");
        return;
      }
      const uploaded: UploadedFile[] = [];
      for (const chip of chipsRef.current) {
        if (chip.status === "failed") continue;
        if (chip.status === "done" && chip.libraryId) {
          uploaded.push({ id: chip.libraryId, name: chip.libraryName ?? chip.file.name });
          continue;
        }
        const result = await uploadOne(chip, target);
        if (result) uploaded.push(result);
      }
      const ok = await onSend(value, uploaded, target);
      if (ok) {
        setText("");
        setChipsList(chipsRef.current.filter((c) => c.status === "failed"));
        setSlashDismissed(false);
        setShowFilePicker(false);
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Handle slash command dismissal
    if (e.key === "Escape" && slashMatches.length) {
      e.preventDefault(); e.stopPropagation(); setSlashDismissed(true); return;
    }
    // Handle file picker dismissal
    if (e.key === "Escape" && showFilePicker) {
      e.preventDefault(); e.stopPropagation(); setShowFilePicker(false); setFileFilter(""); return;
    }
    // Handle file picker navigation
    if (showFilePicker && fileMatches.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setFileActiveIndex((i) => (i + 1) % fileMatches.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setFileActiveIndex((i) => (i - 1 + fileMatches.length) % fileMatches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        if (fileMatches[fileActiveIndex]) insertFileMention(fileMatches[fileActiveIndex]);
        return;
      }
    }
    // Handle send
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      // Don't send if slash palette or file picker is open
      if (slashMatches.length > 0 || showFilePicker) return;
      e.preventDefault();
      void submit();
    }
    // Trigger @file picker
    if (e.key === "@" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Check if we're at a word boundary
      const ta = taRef.current;
      const pos = ta?.selectionStart ?? textRef.current.length;
      const before = textRef.current.slice(0, pos);
      if (!before.endsWith("@")) {
        // Small delay to let the @ character be inserted
        setTimeout(() => {
          setShowFilePicker(true);
          setFileFilter("");
          setFileActiveIndex(0);
        }, 0);
      }
    }
  };

  const onTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    textRef.current = value;
    setText(value);
    setSlashDismissed(false);
    // Check for @ trigger
    const cursorPos = e.target.selectionStart;
    const beforeCursor = value.slice(0, cursorPos);
    const atMatch = beforeCursor.match(/@([^\s@]{0,50})$/);
    if (atMatch) {
      setShowFilePicker(true);
      setFileFilter(atMatch[1].toLowerCase());
      setFileActiveIndex(0);
    } else {
      setShowFilePicker(false);
    }
  };

  const onPaste = useCallback(async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    // Handle image paste first
    if (e.clipboardData.files.length) {
      const handled = await handleImagePaste(e.clipboardData.files);
      if (handled) {
        e.preventDefault();
        return;
      }
      // Fall back to file upload for non-images
      e.preventDefault();
      addFiles(e.clipboardData.files);
    }
  }, [addFiles, handleImagePaste]);

  const working = busy || sending;
  const dictating = dictationState === "listening" || dictationState === "processing";

  const filteredFileMatches = fileMatches.filter((f) =>
    f.path.toLowerCase().includes(fileFilter.toLowerCase()) ||
    f.name.toLowerCase().includes(fileFilter.toLowerCase())
  );

  return (
    <div className={`${s.composer} ${large ? s.composerLarge : ""}`}>
      {error && (
        <div className={s.composerError} role="alert">
          <Icon name="error" size={15} />
          <span>{error}</span>
          {onRetry && <button type="button" className={s.retryLink} onClick={onRetry}>Retry</button>}
        </div>
      )}
      {uploadError && (
        <div className={s.composerError} role="alert">
          <Icon name="error" size={15} /><span>{uploadError}</span>
        </div>
      )}

      {/* Slash command palette */}
      {slashMatches.length > 0 && (
        <div className={s.slashPalette} role="listbox" aria-label="Slash commands">
          {slashMatches.map((c) => (
            <button key={c.name} type="button" role="option" aria-selected={false} className={s.slashRow} onClick={() => insertCommand(c.usage ?? `/${c.name}`)}>
              <span className={s.slashName}>/{c.name}</span>
              <span className={s.slashDesc}>{String(c.description ?? "Insert command")}</span>
            </button>
          ))}
        </div>
      )}

      {/* @file completion picker */}
      {showFilePicker && filteredFileMatches.length > 0 && (
        <div className={s.filePicker} role="listbox" aria-label="File mentions">
          <div className={s.filePickerSearch}>
            <Icon name="search" size={14} />
            <input
              type="text"
              placeholder="Filter files…"
              value={fileFilter}
              onChange={(e) => { setFileFilter(e.target.value); setFileActiveIndex(0); }}
              aria-label="Filter files"
            />
          </div>
          <div className={s.filePickerList}>
            {filteredFileMatches.map((mention, i) => (
              <button
                key={mention.path}
                type="button"
                role="option"
                aria-selected={i === fileActiveIndex}
                className={`${s.filePickerItem} ${i === fileActiveIndex ? s.filePickerActive : ""}`}
                onClick={() => insertFileMention(mention)}
                onMouseEnter={() => setFileActiveIndex(i)}
              >
                <span className={s.filePickerIcon}>
                  <Icon name={mention.type === "folder" ? "folder" : "file"} size={14} />
                </span>
                <span className={s.filePickerPath}>{mention.path}</span>
                <span className={s.filePickerType}>{mention.type === "folder" ? "Folder" : "File"}</span>
              </button>
            ))}
          </div>
          {fileMentions.length > filteredFileMatches.length && (
            <div className={s.filePickerMore}>
              Showing {filteredFileMatches.length} of {fileMentions.length} files
            </div>
          )}
        </div>
      )}

      <div
        className={`${s.composerBox} ${dragOver ? s.composerDragging : ""}`}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={(e) => { if (e.currentTarget === e.target) setDragOver(false); }}
        onDrop={(e) => {
          e.preventDefault(); setDragOver(false);
          addFiles(e.dataTransfer.files);
        }}
      >
        {chips.length > 0 && (
          <div className={s.uploadArea} aria-label="Files for this message">
            <div className={s.uploadList}>
              {chips.map((chip) => (
                <div className={s.uploadItem} key={chip.id}>
                  <Icon
                    name={chip.status === "done" ? "check" : chip.status === "failed" ? "error" : chip.status === "uploading" ? "clock" : "attach"}
                    size={14}
                  />
                  <span className={s.uploadName} title={chip.file.name}>{chip.file.name}</span>
                  <span className={`${s.uploadStatus} ${STATUS_CLASS[chip.status]}`}>
                    {STATUS_LABEL[chip.status]}{chip.status === "uploading" && typeof chip.progress === "number" ? ` ${chip.progress}%` : ""}
                  </span>
                  {chip.status === "uploading" && (
                    <span className={s.uploadMeter} role="progressbar" aria-label={`Uploading ${chip.file.name}`}
                      aria-valuemin={0} aria-valuemax={100} aria-valuenow={chip.progress ?? 0}>
                      <span style={{ width: `${chip.progress ?? 0}%` }} />
                    </span>
                  )}
                  {chip.status === "failed" && (
                    <button type="button" className={s.uploadRetry} onClick={() => void retryChip(chip)}>Retry</button>
                  )}
                  <IconButton
                    label={`Remove ${chip.file.name}`}
                    className={s.chipRemove}
                    onClick={() => setChipsList(chipsRef.current.filter((c) => c.id !== chip.id))}
                  >
                    <Icon name="close" size={12} />
                  </IconButton>
                  {chip.error && <span className={s.uploadError} role="alert">{chip.error}</span>}
                </div>
              ))}
            </div>
            <p className={s.attachNote} role="note">
              Only .zip files may be attached. Zip contents are uploaded to this agent's library before the message is sent and referenced by name — folders are not supported.
              Images pasted directly are inserted as inline markdown.
            </p>
          </div>
        )}

        <textarea
          ref={taRef}
          className={s.textarea}
          value={text}
          rows={1}
          placeholder={placeholder ?? (large ? "Describe a task, ask a question, or paste something to work on…" : "Message Keel…  (/ for commands, @ for files)")}
          aria-label="Message Keel"
          onChange={onTextChange}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />

        {dictationSupported === false && (
          <p className={`${s.dictationStatus} ${s.dictationUnavailable}`}>
            <Icon name="info" size={13} />
            <span>Dictation unavailable in this browser.</span>
          </p>
        )}
        {dictationSupported === true && dictationState !== "idle" && (
          <div
            className={`${s.dictationStatus} ${dictationState === "error" ? s.dictationError : ""}`}
            role={dictationState === "error" ? "alert" : "status"}
            aria-live={dictationState === "error" ? "assertive" : "polite"}
            aria-atomic="true"
          >
            <Icon name={dictationState === "error" ? "error" : dictationState === "stopped" ? "check" : "info"} size={13} />
            <span>{dictationMessage}</span>
          </div>
        )}

        <div className={s.toolbar}>
          <input
            ref={fileRef} type="file" multiple hidden tabIndex={-1} accept=".zip,image/*"
            onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }}
          />
          <IconButton label="Attach files" onClick={() => fileRef.current?.click()} title="Add files to the agent's library">
            <Icon name="attach" size={17} />
          </IconButton>
          <IconButton label="Paste image from clipboard" onClick={async () => {
            try {
              const items = await navigator.clipboard.read();
              for (const item of items) {
                if (item.types.includes("image/png") || item.types.includes("image/jpeg")) {
                  const blob = await item.getType("image/png");
                  const file = new File([blob], "pasted-image.png", { type: "image/png" });
                  await handleImagePaste({ 0: file, length: 1, item: () => file } as unknown as FileList);
                  break;
                }
              }
            } catch {
              notify("Could not read clipboard. Use Ctrl+V to paste images.", "warning");
            }
          }} title="Paste image from clipboard (Ctrl+V)">
            <Icon name="file" size={17} />
          </IconButton>
          {dictationSupported === true && (
            <IconButton
              label={dictating ? "Stop dictation" : "Dictate message"}
              className={`${s.micButton} ${dictationState === "listening" ? s.micActive : ""}`}
              active={dictationState === "listening"}
              title={dictating ? "Stop dictation" : "Dictate into the composer — nothing is sent automatically"}
              onClick={toggleDictation}
            >
              {dictating ? <Icon name="stop" size={17} /> : <MicIcon size={17} />}
            </IconButton>
          )}
          {dictationSupported === false && (
            <IconButton
              label="Dictation unavailable — speech recognition is not supported in this browser"
              className={s.micButton}
              title="Speech recognition is not supported in this browser"
              disabled
            >
              <MicIcon size={17} />
            </IconButton>
          )}
          <span className={s.divider} aria-hidden="true" />
          <select
            className={s.select}
            value={mode}
            onChange={(e) => onModeChange(e.target.value as ComposerMode)}
            aria-label="Permission mode"
            title="Permission mode sent with the message"
          >
            {COMPOSER_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
          </select>
          {models && models.length > 0 && onModelChange ? (
            <label className={s.modelSelect} title="Model saved on this task by the local backend">
              <Icon name="spark" size={13} />
              <select className={s.select} value={modelLabel || models[0]}
                disabled={modelSaving} aria-label="Model for this task"
                onChange={(e) => onModelChange(e.target.value)}>
                {modelLabel && !models.includes(modelLabel) && <option value={modelLabel}>{modelLabel} (current)</option>}
                {models.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </label>
          ) : (modelLabel || providerLabel) ? (
            <span className={s.infoChip} title="No model catalog was reported by the local backend; change the model in settings">
              <Icon name="spark" size={13} />
              <span className={s.infoText}>{[providerLabel, modelLabel].filter(Boolean).join(" · ")}</span>
            </span>
          ) : null}
          <span className={s.spacer} />
          {working ? (
            busy ? (
              <Button variant="danger" size="sm" onClick={onStop} aria-label="Stop the current turn">
                <Icon name="stop" size={13} /> Stop
              </Button>
            ) : (
              <span className={s.uploadingPill} role="status">
                <Icon name="clock" size={13} /> Uploading…
              </span>
            )
          ) : (
            <button
              type="button" className={s.send}
              onClick={() => void submit()}
              disabled={!text.trim() || sending}
              aria-label="Send message"
              title="Send message (Enter)"
            >
              <Icon name="send" size={17} />
            </button>
          )}
        </div>
      </div>

      <p className={s.hints}>
        <span><b>Enter</b> send</span><span><b>Shift+Enter</b> newline</span><span><b>/</b> commands</span><span><b>@</b> files</span>
      </p>
    </div>
  );
}