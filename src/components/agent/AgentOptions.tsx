"use client";

import { useMemo, useState } from "react";
import { isCustomModelId } from "@/domain/agent/model";
import codexEfforts from "@/domain/agent/codex-efforts.json";
import { Input } from "@/components/ui/input";
import { Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Spinner } from "@/components/ui/spinner";
import type { AcpConfigOption, AgentDescriptor } from "@/types/agent";
import { agentModelOptions, type AgentDraftSession, type AgentSessionView } from "@/client/agent/controller";

const FOLLOW_AGENT = "__weibo_im_follow_agent";

function CustomModelDialog({ value, disabled, onApply }: {
  value: string;
  disabled: boolean;
  onApply(model: string): void;
}) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState(value);
  const model = input.trim();
  const valid = isCustomModelId(model);
  return (
    <Dialog open={open} onOpenChange={next => { if (next) setInput(value); setOpen(next); }}>
      <DialogTrigger render={<Button type="button" size="xs" variant="ghost" disabled={disabled} />}>
        {value ? "编辑模型" : "手填模型"}
      </DialogTrigger>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>自定义 Codex 模型</DialogTitle>
          <DialogDescription>填写服务商支持的模型 ID。内置适配器可选择推理强度，不确定时可跟随 Agent 默认。</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={event => {
          event.preventDefault();
          if (!valid || disabled) return;
          onApply(model);
          setOpen(false);
        }}>
          <Input aria-label="模型 ID" placeholder="例如 vendor/model-name" value={input} autoComplete="off"
            maxLength={200} spellCheck={false} onChange={event => setInput(event.target.value)} />
          {model && !valid && <p role="alert" className="text-sm text-destructive">仅填写模型 ID，请勿输入密钥、网址或空格。</p>}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" type="button" />}>取消</DialogClose>
            <Button type="submit" disabled={!valid || disabled}>使用此模型</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ConfigSelect({
  option,
  pending,
  value,
  defaultAllowed = false,
  custom = false,
  label,
  onChange,
  testId,
}: {
  option: AcpConfigOption;
  pending: boolean;
  value: string | null;
  defaultAllowed?: boolean;
  custom?: boolean;
  label?: string;
  onChange(value: string | null): void;
  testId?: string;
}) {
  const items = useMemo(() => {
    const labels = Object.fromEntries((option.options ?? []).map(({ value, group, name }) => [
      value,
      group ? `${group} · ${name}` : option.id === "reasoning_effort" && Object.hasOwn(codexEfforts, value)
        ? codexEfforts[value as keyof typeof codexEfforts] : name,
    ]));
    if (defaultAllowed) labels[FOLLOW_AGENT] = "跟随 Agent 默认";
    if (value && !Object.hasOwn(labels, value)) labels[value] = custom ? value : `${value}（当前不可用）`;
    return labels;
  }, [custom, defaultAllowed, option.id, option.options, value]);
  const hasCurrentChoice = option.options?.some((choice) => choice.value === value);

  return (
    <Select
      size="sm"
      items={items}
      value={value ?? (defaultAllowed ? FOLLOW_AGENT : null)}
      disabled={pending}
      onValueChange={(next) => {
        if (typeof next === "string") onChange(next === FOLLOW_AGENT ? null : next);
      }}
    >
      <SelectTrigger
        data-testid={testId}
        title={label ?? option.name}
        aria-label={label ?? option.name}
        className="w-auto max-w-full min-w-0 gap-1 border-transparent bg-secondary px-1.5 text-xs"
      >
        {label && <span className="shrink-0 text-muted-foreground">{label}</span>}
        <SelectValue placeholder={option.name} className="max-w-36" />
      </SelectTrigger>
      <SelectContent>
        {defaultAllowed && <SelectItem value={FOLLOW_AGENT}>跟随 Agent 默认</SelectItem>}
        {value && !hasCurrentChoice && <SelectItem value={value} disabled>{items[value]}</SelectItem>}
        {option.options?.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>{items[choice.value]}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

interface AgentOptionsProps {
  agents: AgentDescriptor[];
  view: AgentSessionView | null;
  draft: AgentDraftSession;
  draftOptions: AcpConfigOption[] | null;
  draftOptionsLoading: boolean;
  loading: boolean;
  locked: boolean;
  onDraftChange(patch: Partial<AgentDraftSession>): void;
  onSetConfig(id: string, value: string | boolean): void;
}

export function AgentOptions({
  agents, view, draft, draftOptions, draftOptionsLoading, loading, locked, onDraftChange, onSetConfig,
}: AgentOptionsProps) {
  const options = view ? view.configOptions : draftOptions;
  const { model, effort } = agentModelOptions(options);
  const other = view ? options?.filter((option) => option !== model && option !== effort) : [];
  const activeAgentId = view?.record?.agentId;
  const activeAgentName = agents.find((agent) => agent.id === activeAgentId)?.name ?? activeAgentId ?? "ACP";
  const selectValue = (option: AcpConfigOption) => typeof option.currentValue === "string" ? option.currentValue : null;
  const setChoice = (option: AcpConfigOption, value: string | null) => {
    if (value !== null) onSetConfig(option.id, value);
  };

  return (
    <>
      {view ? (
        <span className="max-w-28 truncate px-1 text-xs text-muted-foreground">
          {activeAgentName}
        </span>
      ) : (
        <Select
          size="sm"
          items={Object.fromEntries(agents.map((agent) => [agent.id, agent.name]))}
          value={draft.agentId}
          disabled={locked || !agents.length}
          onValueChange={(next) => {
            const agent = agents.find((item) => item.id === next);
            if (agent?.available) onDraftChange({ agentId: agent.id });
          }}
        >
          <SelectTrigger
            className="w-auto max-w-32 min-w-0 border-transparent bg-secondary px-1.5 text-xs"
            aria-label="选择 Agent"
            data-testid="agent-select"
          >
            <SelectValue placeholder={loading ? "正在检查 Agent" : agents.length ? "选择 Agent" : "未安装 ACP Agent"} />
          </SelectTrigger>
          <SelectContent>
            {agents.map((agent) => (
              <SelectItem key={agent.id} value={agent.id} disabled={!agent.available} data-testid={`agent-choice-${agent.id}`}>
                <span>{agent.name}</span>
                {!agent.available && <small className="ml-1 text-muted-foreground">{agent.reasonCode === "AUTH_REQUIRED" ? "需要登录" : agent.reason ?? "不可用"}</small>}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {model && (
        <ConfigSelect
          option={model}
          pending={locked || Boolean(view?.configPending)}
          value={view ? selectValue(model) : draft.model}
          defaultAllowed={!view}
          label="模型"
          custom={!view && draft.customModel}
          onChange={(value) => view ? setChoice(model, value) : onDraftChange({ model: value, effort: null })}
          testId={view ? "agent-model-select" : "agent-draft-model-select"}
        />
      )}
      {!view && model?.allowCustom && (
        <CustomModelDialog value={draft.customModel ? draft.model ?? "" : ""} disabled={locked}
          onApply={id => onDraftChange({
            model: id, customModel: !model.options?.some(choice => choice.value === id),
          })} />
      )}
      {!view && draftOptionsLoading && (
        <span role="status" className="flex items-center gap-1 px-1 text-xs text-muted-foreground" data-testid="agent-draft-options-loading">
          <Spinner className="size-3" /> 正在读取推理强度
        </span>
      )}
      {!view && draft.customModel && model?.allowCustom && !model.allowCustomEffort && (
        <span className="flex flex-wrap items-center gap-1 px-1 text-xs text-muted-foreground">
          {draft.effort === null ? "手填模型沿用外部适配器的默认强度" : (
            <>
              当前适配器无法预设手填模型的强度
              <Button type="button" size="xs" variant="outline" disabled={locked}
                onClick={() => onDraftChange({ effort: null })}>仅恢复默认强度</Button>
            </>
          )}
        </span>
      )}
      {effort && effort.options?.length ? (
        <ConfigSelect
          option={effort}
          pending={locked || Boolean(view?.configPending)}
          value={view ? selectValue(effort) : draft.effort}
          defaultAllowed={!view}
          label="推理强度"
          onChange={(value) => view ? setChoice(effort, value) : onDraftChange({ effort: value })}
          testId={view ? "agent-effort-select" : "agent-draft-effort-select"}
        />
      ) : null}
      {view && other && other.length > 0 && (
        <Dialog>
          <DialogTrigger render={<Button type="button" size="xs" variant="ghost" />}>
            <Settings2 className="size-3.5" aria-hidden /> 会话设置
          </DialogTrigger>
          <DialogContent className="max-h-[85dvh] overflow-auto">
            <DialogHeader>
              <DialogTitle>会话设置</DialogTitle>
              <DialogDescription className="text-sm">调整当前会话的运行方式。选项由 {activeAgentName} 提供。</DialogDescription>
            </DialogHeader>
            {other.map((option) => (
              <div key={option.id} className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-sm font-medium">{option.category === "mode" ? "执行模式" : option.name}</p>
                  {option.description && <p className="text-xs text-muted-foreground">{option.description}</p>}
                </div>
                {option.type === "boolean" ? (
                  <Switch
                    aria-label={option.name}
                    checked={option.currentValue === true}
                    disabled={locked || Boolean(view.configPending)}
                    onCheckedChange={(value) => onSetConfig(option.id, value)}
                  />
                ) : (
                  <ConfigSelect
                    option={option}
                    pending={locked || Boolean(view.configPending)}
                    value={selectValue(option)}
                    onChange={(value) => setChoice(option, value)}
                  />
                )}
              </div>
            ))}
          </DialogContent>
        </Dialog>
      )}
      {model && (
        <p className="w-full truncate px-1 text-xs text-muted-foreground" data-testid="agent-model-summary"
          title={(!view && draft.model) || selectValue(model) || undefined}>
          {view ? "当前" : draft.model ? "已选" : "默认"} · {(!view && draft.model) || selectValue(model) || "未报告"}
          {" · 服务商 "}{model.provider || "未报告"}
        </p>
      )}
      {view?.configPending && (
        <span role="status" className="flex items-center gap-1 px-1 text-xs text-muted-foreground">
          <Spinner className="size-3" /> 正在应用设置
        </span>
      )}
    </>
  );
}
