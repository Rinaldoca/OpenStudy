/* Saved, shared Ask AI chats (backend: app/routers/ai_chats.py). Everyone with
 * AI access sees every chat, so lists and open chats poll for each other's
 * messages. */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, apiFetch } from "./api";
import type { ProviderId } from "./ai";

export type ChatSummary = {
  id: string;
  title: string;
  updated_at: string;
  created_by_name: string | null;
  messages: number;
};
export type ChatMessage = {
  id: number;
  role: "user" | "assistant" | "error";
  content: string;
  provider: ProviderId | null;
  model: string | null;
  context: { path?: string; page?: number; selection?: string } | null;
  created_at: string;
  author_name: string | null;
  images: string[];
  /** Tokens the CLI reported for this answer (null for questions, errors, older answers). */
  usage?: TokenUsage | null;
};
export type TokenUsage = { input: number; output: number; cache_read: number; thinking: number; model: string };

/** 1234 → "1.2k", 1_250_000 → "1.25M". */
export function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}
export type Chat = { id: string; title: string; messages: ChatMessage[]; pending: boolean };
export type ModelOption = { id: string; label: string };
export type PastedImage = { mime: string; data: string; url: string; snap?: boolean }; // data = base64, url = preview; snap = auto-attached picture of the selection

export function useChats(enabled: boolean, search = "") {
  const q = search.trim();
  return useQuery({
    queryKey: ["ai", "chats", q],
    queryFn: () => apiFetch<ChatSummary[]>("/api/ai/chats", { query: { q: q || undefined } }),
    placeholderData: (prev) => prev, // keep the list while a new search loads
    enabled,
    refetchInterval: enabled ? 15_000 : false,
  });
}

export function useChat(id: string | null, sending: boolean) {
  return useQuery({
    queryKey: ["ai", "chat", id],
    queryFn: () => api.get<Chat>(`/api/ai/chats/${id}`),
    enabled: Boolean(id),
    // Faster while someone's question is waiting for an answer.
    refetchInterval: (q) => (q.state.data?.pending || sending ? 2_500 : 6_000),
  });
}

export function useModels(enabled: boolean) {
  return useQuery({
    queryKey: ["ai", "models"],
    queryFn: () => api.get<Partial<Record<ProviderId, ModelOption[]>>>("/api/ai/models"),
    enabled,
    staleTime: 10 * 60_000,
  });
}

export type SendInput = {
  chatId: string | null;
  provider: ProviderId;
  model: string;
  question: string;
  selection?: string;
  path?: string;
  page?: number;
  images: PastedImage[];
  /** Course folder the AI may read (Claude); "" = off. */
  course: string;
  /** Aborting stops *waiting* for the answer; the server still finishes it. */
  signal?: AbortSignal;
};

export function useSendMessage(onChatCreated: (id: string) => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: SendInput) => {
      let chatId = input.chatId;
      if (!chatId) {
        chatId = (await api.post<{ id: string }>("/api/ai/chats", {})).id;
        onChatCreated(chatId);
      }
      qc.invalidateQueries({ queryKey: ["ai", "chats"] });
      return apiFetch<Chat>(`/api/ai/chats/${chatId}/messages`, {
        method: "POST",
        signal: input.signal,
        body: {
          provider: input.provider,
          model: input.model,
          question: input.question,
          selection: input.selection,
          path: input.path,
          page: input.page,
          images: input.images.map(({ mime, data }) => ({ mime, data })),
          course: input.course,
        },
      });
    },
    onError: () => {
      // Stopped or failed: the stored question (and maybe answer) is still on the server.
      qc.invalidateQueries({ queryKey: ["ai"] });
    },
    onSuccess: (chat) => {
      qc.setQueryData(["ai", "chat", chat.id], chat);
      qc.invalidateQueries({ queryKey: ["ai", "chats"] });
    },
  });
}

export function useRenameChat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => api.patch(`/api/ai/chats/${id}`, { title }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["ai"] }),
  });
}

export function useDeleteChat() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del(`/api/ai/chats/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["ai", "chats"] }),
  });
}

/** Chats grouped for the sidebar: today, the last 7 days, older. */
export function groupChats<T extends { updated_at: string }>(list: T[], now = new Date()): { key: "today" | "week" | "older"; items: T[] }[] {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const weekAgo = startOfToday - 6 * 86_400_000;
  const groups = { today: [] as T[], week: [] as T[], older: [] as T[] };
  for (const c of list) {
    const ts = new Date(c.updated_at).getTime();
    groups[ts >= startOfToday ? "today" : ts >= weekAgo ? "week" : "older"].push(c);
  }
  return (["today", "week", "older"] as const).filter((k) => groups[k].length).map((key) => ({ key, items: groups[key] }));
}

/** A chat as a Markdown document (for export). */
export function chatToMarkdown(title: string, messages: ChatMessage[], names: { you: string; ai: string }): string {
  const out = [`# ${title}`, ""];
  for (const m of messages) {
    if (m.role === "user") {
      out.push(`## ${m.author_name ?? names.you}`, "");
      if (m.context?.path) out.push(`*${m.context.path}${m.context.page ? `, p. ${m.context.page}` : ""}*`, "");
      if (m.context?.selection) out.push(...m.context.selection.split("\n").map((l) => `> ${l}`), "");
      out.push(m.content, "");
    } else {
      out.push(`## ${m.role === "error" ? "⚠️" : (m.provider ?? names.ai)}`, "", m.content, "");
    }
  }
  return out.join("\n");
}

/** A value kept in localStorage (per browser), e.g. panel width or chosen model. */
export function useStored<T>(key: string, fallback: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
      return fallback;
    }
  });
  return [
    value,
    (v: T) => {
      setValue(v);
      try {
        localStorage.setItem(key, JSON.stringify(v));
      } catch {
        /* private mode: keep it for this session */
      }
    },
  ];
}

const ACCEPTED = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_BYTES = 4_500_000; // server allows 5 MB; leave room

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",", 2)[1] ?? "");
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/** Big or unusual images (HEIC, huge screenshots) are redrawn as JPEG ≤ 2400 px. */
async function shrink(file: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("couldn't convert image"))), "image/jpeg", 0.85)
  );
}

export async function prepareImage(file: Blob): Promise<PastedImage> {
  const blob = ACCEPTED.includes(file.type) && file.size <= MAX_BYTES ? file : await shrink(file);
  if (blob.size > MAX_BYTES) throw new Error("image is too large");
  return { mime: blob.type, data: await toBase64(blob), url: URL.createObjectURL(blob) };
}
