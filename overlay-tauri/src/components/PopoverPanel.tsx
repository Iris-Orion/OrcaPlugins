import { HugeiconsIcon } from '@hugeicons/react'
import {
  Alert02Icon,
  BotIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  GitBranchIcon,
  Globe02Icon,
  Loading03Icon,
  Notification01Icon,
  NotificationOff01Icon,
  Terminal,
} from '@hugeicons/core-free-icons'
import { useState } from 'react'
import { DesktopGlassSurface } from '@/components/DesktopGlassSurface'
import { GlassActionButton, GlassBadge, GlassButton } from '@/components/liquid-glass'
import { formatRelativeTime } from '@/lib/layout'
import { NIPPON_COLORS } from '@/lib/nippon-colors'
import type { AgentItem, BridgeSnapshot } from '@/types'

interface PopoverPanelProps {
  snapshot: BridgeSnapshot
  connected: boolean
  now: number
  onFocusAgent: (workspaceId: string | null, terminalId: string | null) => Promise<void>
  onAnswerBotItem: (
    itemNumber: number,
    selectedOption: string,
    environment?: string | null
  ) => Promise<void>
  onToggleMute: () => Promise<void>
  onToggleRemote: () => Promise<void>
  onClose: () => void
}

function agentBadgeMeta(state: AgentItem['state']): { label: string; color: string; bg: string } {
  switch (state) {
    case 'failure':
      return {
        label: '执行失败',
        color: NIPPON_COLORS.failure.text,
        bg: NIPPON_COLORS.failure.hex,
      }
    case 'blocked':
      return {
        label: '已阻塞',
        color: NIPPON_COLORS.waiting.text,
        bg: NIPPON_COLORS.waiting.hex,
      }
    case 'waiting':
      return {
        label: '等待输入',
        color: NIPPON_COLORS.waiting.text,
        bg: NIPPON_COLORS.waiting.hex,
      }
    case 'working':
      return {
        label: '运行中',
        color: NIPPON_COLORS.working.text,
        bg: NIPPON_COLORS.working.hex,
      }
    default:
      return {
        label: '已完成',
        color: NIPPON_COLORS.success.text,
        bg: NIPPON_COLORS.success.hex,
      }
  }
}

export function PopoverPanel({
  snapshot,
  connected,
  now,
  onFocusAgent,
  onAnswerBotItem,
  onToggleMute,
  onToggleRemote,
  onClose,
}: PopoverPanelProps) {
  const [answeringKey, setAnsweringKey] = useState<string | null>(null)

  const criticalAgents = snapshot.agents.filter(
    (a) => a.state === 'waiting' || a.state === 'blocked' || a.state === 'failure'
  )
  const workingAgents = snapshot.agents.filter((a) => a.state === 'working')
  const botItems = snapshot.botItems
  const hasRecentSuccess = now <= snapshot.recentSuccessUntil
  const isEmpty =
    criticalAgents.length === 0 &&
    botItems.length === 0 &&
    workingAgents.length === 0 &&
    snapshot.runningAutomations.length === 0 &&
    snapshot.failedAutomations.length === 0

  return (
    <DesktopGlassSurface
      radius={24}
      bezel={20}
      refract={14}
      dispersion={0.6}
      blur={0.018}
      tintHex="#14161C"
      tintAlpha={0.46}
      className="flex max-h-[372px] w-[336px] flex-col gap-3 p-3.5 text-white"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[14px] font-semibold tracking-tight text-white">
            <span>Orca 通知中心</span>
            {snapshot.muted && (
              <GlassBadge className="border-white/15 bg-white/10 text-[11px] text-[#E9B36D]">
                静音
              </GlassBadge>
            )}
          </div>
          <p className="mt-0.5 mb-0 text-[11.5px] text-white/65">
            {connected ? (
              <>
                <span className="inline-flex items-center gap-1 text-[#F59E0B]">
                  运行 {snapshot.counts.working}
                </span>
                <span> · </span>
                <span className="inline-flex items-center gap-1 text-[#60A5FA]">
                  待输入 {snapshot.counts.waiting}
                </span>
                <span> · </span>
                <span className="inline-flex items-center gap-1 text-[#F87171]">
                  异常 {snapshot.counts.failures}
                </span>
              </>
            ) : (
              '正在等待 Orca 插件桥接连接…'
            )}
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          <GlassButton
            size="sm"
            pull={false}
            aria-label={snapshot.showRemote ? '隐藏远程服务器状态' : '显示远程服务器状态'}
            title={snapshot.showRemote ? '远程服务器：已显示（点击隐藏）' : '远程服务器：已隐藏（点击显示）'}
            className={`!h-8 !gap-1 !px-2 text-[11px] ${
              snapshot.showRemote
                ? '!border-[#3B82F6]/55 !bg-[#3B82F6]/25 !text-[#93C5FD]'
                : '!border-white/15 !bg-white/5 !text-white/50'
            }`}
            onClick={() => onToggleRemote()}
          >
            <HugeiconsIcon icon={Globe02Icon} className="size-3.5" />
            <span>远程</span>
          </GlassButton>
          <GlassButton
            size="sm"
            pull={false}
            aria-label={snapshot.muted ? '取消静音' : '静音弹窗'}
            className="w-8 !px-0"
            onClick={() => onToggleMute()}
          >
            <HugeiconsIcon
              icon={snapshot.muted ? NotificationOff01Icon : Notification01Icon}
              className="size-3.5"
            />
          </GlassButton>
          <GlassButton
            size="sm"
            pull={false}
            aria-label="收起面板"
            className="w-8 !px-0"
            onClick={onClose}
          >
            <HugeiconsIcon icon={Cancel01Icon} className="size-3.5" />
          </GlassButton>
        </div>
      </div>

      <div className="flex flex-col gap-2.5 overflow-y-auto pr-0.5">
        {criticalAgents.map((agent) => {
          const meta = agentBadgeMeta(agent.state)
          return (
            <div
              key={agent.key}
              className="flex flex-col gap-2 rounded-2xl border border-white/12 bg-black/30 p-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 truncate text-[13px] font-semibold text-white">
                    <span className="truncate">{agent.workspaceName}</span>
                    {agent.hostLabel && (
                      <span className="shrink-0 rounded bg-[#3B82F6]/25 px-1.5 py-0.5 text-[10px] font-medium text-[#93C5FD]">
                        {agent.hostLabel}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-white/65">
                    {agent.branch && (
                      <span className="inline-flex items-center gap-1">
                        <HugeiconsIcon icon={GitBranchIcon} className="size-3" />
                        <span className="max-w-[130px] truncate">{agent.branch}</span>
                      </span>
                    )}
                    <span className="inline-flex items-center gap-1">
                      <HugeiconsIcon icon={Clock01Icon} className="size-3" />
                      <span>{formatRelativeTime(agent.stateStartedAt || agent.updatedAt, now)}</span>
                    </span>
                  </div>
                </div>
                <span
                  className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium"
                  style={{
                    backgroundColor: `${meta.bg}38`,
                    color: meta.color,
                    border: `1px solid ${meta.bg}66`,
                  }}
                >
                  {meta.label}
                </span>
              </div>

              {agent.terminalPreview.length > 0 && (
                <pre className="m-0 overflow-hidden rounded-xl border border-white/8 bg-black/45 px-2.5 py-2 font-mono text-[11px] leading-[1.45] whitespace-pre-wrap break-all text-white/85">
                  {agent.terminalPreview.slice(-3).join('\n')}
                </pre>
              )}

              <div className="flex items-center justify-between gap-2 pt-0.5">
                <span className="truncate text-[11px] text-white/55">{agent.title}</span>
                <GlassActionButton
                  size="sm"
                  material="tinted"
                  className="bg-[#3B82F6]/85 text-white"
                  icon={<HugeiconsIcon icon={Terminal} className="size-3.5" />}
                  pendingLabel="跳转中"
                  successLabel="已聚焦"
                  errorLabel="重试跳转"
                  resetAfter={1800}
                  onAction={() => onFocusAgent(agent.workspaceId, agent.terminalId)}
                >
                  前往终端
                </GlassActionButton>
              </div>
            </div>
          )
        })}

        {botItems.map((item) => (
          <div
            key={item.uid}
            className="flex flex-col gap-2 rounded-2xl border border-[#3B82F6]/40 bg-black/30 p-3"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[13px] font-semibold text-white">
                  <HugeiconsIcon icon={BotIcon} className="size-3.5 shrink-0 text-[#60A5FA]" />
                  <span className="truncate">{item.title}</span>
                  {item.environment && item.environment !== 'local' && (
                    <span className="shrink-0 rounded bg-[#3B82F6]/25 px-1.5 py-0.5 text-[10px] font-medium text-[#93C5FD]">
                      {item.environment}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 text-[11px] text-white/60">
                  {item.botName} · #{item.number} · {formatRelativeTime(item.updatedAt, now)}
                </div>
              </div>
              <span
                className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium"
                style={{
                  backgroundColor: `${NIPPON_COLORS.waiting.hex}38`,
                  color: NIPPON_COLORS.waiting.text,
                  border: `1px solid ${NIPPON_COLORS.waiting.hex}66`,
                }}
              >
                待输入
              </span>
            </div>

            {item.ask && (
              <p className="m-0 text-xs leading-relaxed text-white/85">{item.ask}</p>
            )}

            {item.options.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-1">
                {item.options.map((opt) => {
                  const key = `${item.number}:${opt}`
                  const isBusy = answeringKey === key
                  return (
                    <GlassButton
                      key={opt}
                      size="sm"
                      material="tinted"
                      pull={false}
                      disabled={isBusy}
                      className="bg-[#3B82F6]/85 text-white"
                      onClick={async () => {
                        setAnsweringKey(key)
                        try {
                          await onAnswerBotItem(item.number, opt, item.environment)
                        } finally {
                          setAnsweringKey(null)
                        }
                      }}
                    >
                      {opt}
                    </GlassButton>
                  )
                })}
              </div>
            )}
          </div>
        ))}

        {snapshot.failedAutomations.map((run) => (
          <div
            key={run.id}
            className="flex items-center justify-between gap-2 rounded-2xl border border-[#EF4444]/40 bg-black/30 px-3 py-2.5"
          >
            <div className="flex min-w-0 items-center gap-2">
              <HugeiconsIcon icon={Alert02Icon} className="size-4 shrink-0 text-[#EF4444]" />
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold text-white">{run.name}</div>
                <div className="truncate text-[11px] text-white/60">
                  {run.error || '自动化运行失败'}
                </div>
              </div>
            </div>
            <span className="shrink-0 text-[11px] text-[#FEF2F2]">异常</span>
          </div>
        ))}

        {workingAgents.length > 0 && (
          <div className="flex flex-col gap-2 rounded-2xl border border-[#F59E0B]/35 bg-black/28 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#FBBF24]">
                <HugeiconsIcon icon={Loading03Icon} className="size-3.5 animate-spin text-[#F59E0B]" />
                <span>正在运行的 Agent 线程 ({workingAgents.length})</span>
              </div>
              <span
                className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                style={{
                  backgroundColor: `${NIPPON_COLORS.working.hex}30`,
                  color: NIPPON_COLORS.working.text,
                  border: `1px solid ${NIPPON_COLORS.working.hex}66`,
                }}
              >
                运行中
              </span>
            </div>
            <div className="flex flex-col gap-2">
              {workingAgents.map((agent) => (
                <div
                  key={agent.key}
                  className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/5 px-2.5 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 truncate text-xs font-semibold text-white">
                      <span className="size-1.5 shrink-0 rounded-full bg-[#F59E0B] shadow-[0_0_6px_#F59E0B]" />
                      <span className="truncate">{agent.workspaceName}</span>
                      {agent.hostLabel && (
                        <span className="shrink-0 rounded bg-[#3B82F6]/25 px-1.5 py-0.5 text-[10px] font-medium text-[#93C5FD]">
                          {agent.hostLabel}
                        </span>
                      )}
                      {agent.agent && (
                        <span className="shrink-0 rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-normal text-white/75">
                          {agent.agent}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 text-[11px] text-white/60">
                      <span className="truncate">{agent.title}</span>
                      <span className="shrink-0">
                        {formatRelativeTime(agent.stateStartedAt || agent.updatedAt, now)}
                      </span>
                    </div>
                  </div>
                  {(agent.workspaceId || agent.terminalId) && (
                    <button
                      type="button"
                      onClick={() => void onFocusAgent(agent.workspaceId, agent.terminalId)}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-[#F59E0B]/45 bg-[#F59E0B]/20 px-2 py-1 text-[11px] font-medium text-[#FFF7E6] transition-colors hover:bg-[#F59E0B]/35 active:bg-[#F59E0B]/45"
                    >
                      <HugeiconsIcon icon={Terminal} className="size-3" />
                      <span>查看</span>
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {snapshot.runningAutomations.length > 0 && (
          <div className="flex items-center justify-between rounded-2xl border border-white/10 bg-black/22 px-3 py-2 text-xs text-white/80">
            <span>运行中的自动化任务</span>
            <span className="font-semibold text-[#8ECBF0]">
              {snapshot.runningAutomations.length}
            </span>
          </div>
        )}

        {isEmpty && (
          <div className="flex items-center gap-2 rounded-2xl border border-white/10 bg-black/20 px-3 py-3 text-xs text-white/70">
            <HugeiconsIcon
              icon={CheckmarkCircle02Icon}
              className="size-4 shrink-0"
              style={{
                color: hasRecentSuccess ? NIPPON_COLORS.success.hex : NIPPON_COLORS.idle.text,
              }}
            />
            <span>
              {hasRecentSuccess ? '任务刚刚顺利完成，当前无待办事项。' : '所有工作区运行平稳，当前空闲。'}
            </span>
          </div>
        )}
      </div>
    </DesktopGlassSurface>
  )
}
