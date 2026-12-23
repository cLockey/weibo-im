"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Eye, FileText, FolderOpen, Sparkles } from "lucide-react";
import { attachmentSummaryPrompt } from "@/client/agent/attachment";
import { requestAgentFile, type AgentFile, type AgentFileAction, type AgentFilePreview } from "@/client/agent/transport";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";

interface AgentFileDialogProps {
  id: string;
  onClose: () => void;
  onSummarize: (question: string) => void;
}

export function AgentFileDialog({ id, onClose, onSummarize }: AgentFileDialogProps) {
  const [file, setFile] = useState<AgentFile | null>(null);
  const [pending, setPending] = useState<AgentFileAction | null>("info");
  const [preview, setPreview] = useState<AgentFilePreview | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const request = useRef<AbortController | null>(null);

  const load = useCallback((action: AgentFileAction, insertPrompt?: (question: string) => void) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    void requestAgentFile(id, action, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (action === "info") {
        if (!result.file) throw new Error("未找到这个附件的下载记录。");
        setFile(result.file);
      } else if (action === "preview") {
        if (!result.preview?.text) throw new Error("无法提取此文件的文字。");
        if (insertPrompt) insertPrompt(attachmentSummaryPrompt(result.file.filename, result.preview));
        else setPreview(result.preview);
      } else if (action === "saveAs") {
        setStatus(result.cancelled ? "已取消另存为" : "文件已另存");
      }
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "文件操作失败。");
    }).finally(() => {
      if (request.current === controller) {
        request.current = null;
        setPending(null);
      }
    });
  }, [id]);

  function run(action: AgentFileAction, summarize = false) {
    if (pending) return;
    setError("");
    setStatus("");
    setPending(action);
    load(action, summarize ? question => {
      onClose();
      onSummarize(question);
    } : undefined);
  }

  useEffect(() => {
    load("info");
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [load]);

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="break-all select-text">{file?.filename ?? "本地附件"}</DialogTitle>
          <DialogDescription className="break-all text-sm select-text">
            {file ? `${file.mimeType} · ${file.size.toLocaleString()} 字节` : "仅可查看当前账号已下载的文件。"}
          </DialogDescription>
        </DialogHeader>
        {file && (
          <>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" disabled={!!pending} onClick={() => run("preview")}>
                <Eye /> 预览
              </Button>
              {file.canOpen && (
                <Button type="button" size="sm" variant="outline" disabled={!!pending} onClick={() => run("open")}>
                  <FileText /> 打开
                </Button>
              )}
              <Button type="button" size="sm" variant="outline" disabled={!!pending} onClick={() => run("reveal")}>
                <FolderOpen /> 打开所在文件夹
              </Button>
              <Button type="button" size="sm" variant="outline" disabled={!!pending} onClick={() => run("saveAs")}>
                <Download /> 另存为
              </Button>
              <Button type="button" size="sm" variant="outline" disabled={!!pending} onClick={() => run("preview", true)}>
                <Sparkles /> 总结
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">“总结”会把附件预览填入草稿。确认发送后，在线模型服务商可能收到这些内容。</p>
          </>
        )}
        {pending && <p role="status" className="flex items-center gap-2 text-sm"><Spinner /> 正在处理附件…</p>}
        {status && <p role="status" className="text-sm text-muted-foreground">{status}</p>}
        {error && <p role="alert" className="text-sm break-all text-destructive">{error}</p>}
        {error && !file && <Button type="button" variant="outline" onClick={() => run("info")}>重试</Button>}
        {preview && (
          <section aria-label="附件预览" className="max-h-[47dvh] overflow-auto rounded-md border bg-muted p-3">
            <pre className="font-sans text-sm leading-relaxed break-all whitespace-pre-wrap select-text">{preview.text}</pre>
            {preview.truncated && <p className="mt-2 text-xs text-muted-foreground">仅预览部分内容</p>}
          </section>
        )}
      </DialogContent>
    </Dialog>
  );
}
