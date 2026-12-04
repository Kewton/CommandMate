/**
 * Terminal Page
 * Provides direct terminal access through the browser
 */

'use client';

import React, { use, useState } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { ArrowLeft, Terminal, Monitor, Code, Bot, Zap, Sparkles, SquareTerminal } from 'lucide-react';
import { Spinner } from '@/components/ui/Spinner';
import { isTmuxControlModeEnabledForClient } from '@/lib/tmux/tmux-control-mode-flags';
import { usePcDisplaySizeContext } from '@/contexts/PcDisplaySizeContext';
import { getTerminalFontSize } from '@/hooks/usePcDisplaySize';

/**
 * Dynamic import of TerminalComponent with SSR disabled.
 * xterm.js requires browser APIs (DOM, canvas) that are not available during SSR.
 * Uses .then() pattern because TerminalComponent is a named export.
 */
const TerminalComponent = dynamic(
  () =>
    import('@/components/Terminal').then((mod) => ({
      default: mod.TerminalComponent,
    })),
  {
    ssr: false,
    loading: () => (
      <div className="flex items-center justify-center h-full bg-gray-900 text-gray-400">
        <Spinner size="lg" className="mr-2" />
        <span>Loading terminal...</span>
      </div>
    ),
  }
);

export default function TerminalPage({
  params
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = use(params);
  const [selectedTool, setSelectedTool] = useState<string>('claude');
  const controlModeEnabled = isTmuxControlModeEnabledForClient();
  // Issue #915: terminal font size follows the PC display size selection.
  const { size: pcDisplaySize } = usePcDisplaySizeContext();
  const terminalFontSize = getTerminalFontSize(pcDisplaySize);

  const cliTools = [
    { id: 'claude', name: 'Claude', Icon: Bot, color: 'bg-purple-600' },
    { id: 'codex', name: 'Codex', Icon: Zap, color: 'bg-blue-600' },
    { id: 'gemini', name: 'Gemini', Icon: Sparkles, color: 'bg-green-600' },
    // Issue #2046: opencode was missing from this list even though it has been a
    // first-class CLI tool since #1758. This page is unlinked, so the omission
    // only showed up for someone typing the URL — which is exactly the operator
    // most likely to want a raw pane on an opencode session.
    { id: 'opencode', name: 'OpenCode', Icon: Code, color: 'bg-amber-600' },
    // Issue #4707-3: opencode-v2 is a first-class CLI tool but was missing from
    // this list, the same omission #2046 fixed for v1. This page is unlinked, so
    // it only showed up for someone typing the URL. Q3: v2 only — the other
    // unlisted tools (copilot / antigravity / command-code / vibe-local) are a
    // separate, tracked change because adding them alters this list's shape.
    { id: 'opencode-v2', name: 'OpenCode V2', Icon: Code, color: 'bg-orange-600' },
    { id: 'bash', name: 'Bash', Icon: SquareTerminal, color: 'bg-gray-600' },
  ];

  return (
    <div className="h-screen flex flex-col bg-gray-900">
      {/* Header */}
      <div className="bg-gray-800 border-b border-gray-700 px-4 py-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-4">
            <Link
              href={`/worktrees/${id}`}
              className="flex items-center gap-2 text-gray-400 hover:text-white transition-colors"
            >
              <ArrowLeft size={20} />
              <span>Back</span>
            </Link>

            <div className="flex items-center gap-2 text-white">
              <Terminal size={20} />
              <h1 className="text-lg font-semibold">
                Terminal: {id}
              </h1>
            </div>
          </div>

          {/* CLI Tool Selector */}
          <div className="flex items-center gap-2">
            {cliTools.map((tool) => (
              <button
                key={tool.id}
                onClick={() => setSelectedTool(tool.id)}
                className={`
                  px-4 py-2 rounded-lg flex items-center gap-2 transition-all
                  ${selectedTool === tool.id
                    ? `${tool.color} text-white shadow-lg`
                    : 'bg-gray-700 text-gray-300 hover:bg-gray-600'
                  }
                `}
              >
                <tool.Icon size={20} aria-hidden="true" />
                <span className="text-sm font-medium">{tool.name}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Terminal Container */}
      <div className="flex-1 p-4">
        {!controlModeEnabled && (
          <div className="mb-4 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
            Tmux control mode is disabled for this client. Live streaming is unavailable until
            `NEXT_PUBLIC_TMUX_CONTROL_MODE_ENABLED=true`.
          </div>
        )}
        <div className="h-full bg-gray-800 rounded-lg overflow-hidden shadow-2xl">
          <TerminalComponent
            worktreeId={id}
            cliToolId={selectedTool}
            className="h-full"
            controlModeEnabled={controlModeEnabled}
            fontSize={terminalFontSize}
          />
        </div>
      </div>

      {/* Status Bar */}
      <div className="bg-gray-800 border-t border-gray-700 px-4 py-2">
        <div className="flex items-center justify-between text-xs text-gray-400">
          <div className="flex items-center gap-4">
            <span className="flex items-center gap-1">
              <Monitor size={14} />
              {controlModeEnabled ? 'Control Mode' : 'Snapshot Fallback'}
            </span>
            <span className="flex items-center gap-1">
              <Code size={14} />
              {selectedTool.toUpperCase()} Session
            </span>
          </div>
          <div>
            <span className="text-gray-500">
              Press Ctrl+C to interrupt • Ctrl+D to exit
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
