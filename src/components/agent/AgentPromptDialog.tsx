"use client";

import { useRef, useState } from "react";
import { ArrowUpRight, Copy } from "lucide-react";
import { feedLabel, type AgentScope } from "@/domain/agent/feed";
import { externalPromptQuestion, formatExternalPrompt } from "@/client/agent/prompt";
import { fetchAgentCli } from "@/client/agent/transport";
import { usePrivacyMode } from "@/client/im/privacy";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";

interface PromptPreview {
  text: string;
  error: string | null;
  loading: boolean;
}

interface HandoffDraft {
  scope: AgentScope;
  draft: string;
}

const EMPTY_PREVIEW: PromptPreview = { text: "", error: null, loading: false };

export function AgentPromptDialog({ draft, scope }: HandoffDraft) {
  const privacy = usePrivacyMode();
  const [preview, setPreview] = useState(EMPTY_PREVIEW);
  const [handoff, setHandoff] = useState<HandoffDraft>({ scope, draft });
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "manual">("idle");
  const textarea = useRef<HTMLTextAreaElement>(null);
  const request = useRef<AbortController | null>(null);

  const load = async (input: HandoffDraft) => {
    request.current?.abort();
    const loadRequest = new AbortController();
    request.current = loadRequest;
    setPreview({ ...EMPTY_PREVIEW, loading: true });
    setCopyStatus("idle");
    try {
      const endpoint = await fetchAgentCli({ signal: loadRequest.signal });
      if (request.current === loadRequest) {
        setPreview({ text: formatExternalPrompt(endpoint, input.scope, input.draft), error: null, loading: false });
      }
    } catch (error) {
      if (request.current === loadRequest && !loadRequest.signal.aborted) {
        setPreview({ text: "", error: error instanceof Error ? error.message : "无法读取本机 CLI", loading: false });
      }
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(preview.text);
      setCopyStatus("copied");
    } catch {
      textarea.current?.focus();
      textarea.current?.select();
      setCopyStatus("manual");
    }
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (open) {
          const input = { scope, draft };
          setHandoff(input);
          void load(input);
        } else {
          request.current?.abort();
          request.current = null;
        }
      }}
    >
      <DialogTrigger render={<Button type="button" size="xs" variant="ghost" className="text-muted-foreground" />}
        data-testid="agent-copy-prompt">
        用自己的 Agent <ArrowUpRight className="size-3" aria-hidden />
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] overflow-y-auto" data-testid="agent-prompt-dialog">
        <DialogHeader>
          <DialogTitle>用自己的 Agent</DialogTitle>
          <DialogDescription className="text-sm">
            复制下方指令，粘贴到这台电脑上能执行命令的 Agent，例如终端里的 Codex。使用时保持 Weibo IM 打开。
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-md border border-border bg-card px-3 py-2 text-sm">
          <dt className="text-muted-foreground">{Array.isArray(handoff.scope) ? "引用的聊天" : "微博范围"}</dt>
          <dd className="break-words" data-testid="agent-handoff-scope">
            {Array.isArray(handoff.scope) ? handoff.scope.map(({ key, name }, index) => privacy
              ? `${key.startsWith("group:") ? "群聊" : "私信"} ${index + 1}`
              : name ?? key).join("、") || "未添加" : feedLabel(handoff.scope, privacy)}
          </dd>
          <dt className="text-muted-foreground">问题</dt>
          <dd className="line-clamp-3 break-words" data-testid="agent-handoff-question">
            {externalPromptQuestion(handoff.scope, handoff.draft)}
          </dd>
        </dl>
        {preview.loading && (
          <span role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner className="size-4" /> 正在读取本机 CLI
          </span>
        )}
        {preview.error && <p role="alert" className="text-sm text-destructive">{preview.error}</p>}
        {preview.text && (
          <textarea
            ref={textarea}
            readOnly
            rows={privacy ? 3 : 10}
            value={privacy ? "隐私模式已隐藏指令预览。复制的完整指令仍包含本机路径及所选范围的标识。" : preview.text}
            onCopy={privacy && copyStatus === "manual" ? (event) => {
              event.preventDefault();
              event.clipboardData.setData("text/plain", preview.text);
              setCopyStatus("copied");
            } : undefined}
            aria-label="给 Agent 的中文指令"
            data-testid="agent-prompt-text"
            className="w-full resize-y rounded-md border border-border bg-muted px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground"
          />
        )}
        <DialogFooter className="items-center justify-end">
          <span aria-live="polite" className="mr-auto text-xs text-muted-foreground">
            {copyStatus === "copied" && "已复制，可粘贴到你的 Agent。"}
            {copyStatus === "manual" && "已选中指令，按 Ctrl+C 或 ⌘C 复制。"}
          </span>
          {preview.error ? (
            <Button type="button" size="sm" onClick={() => void load(handoff)}>重试</Button>
          ) : (
            <Button type="button" size="sm" disabled={!preview.text} onClick={() => void copy()}
              data-testid="agent-prompt-confirm-copy">
              <Copy className="size-3.5" /> 复制指令
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
