'use client'

import {
  CodeBlockWordsProvider,
  type CodeBlockWords,
} from '@fairgarden/design/content/code-block/CodeBlockWords'
import { ToastProvider } from '@fairgarden/design/feedback/toast'

/*
 * The words of the parts that take them from a provider: the toasts, and
 * the code blocks, which the docs engine renders where a page can't pass
 * them any. A client module, since some are functions of a file's name or a
 * count.
 */
const codeBlockWords: CodeBlockWords = {
  files: 'Files',
  variant: 'Variant',
  transform: 'Transpile to JavaScript',
  switching: (target) => `Switching to ${target}…`,
  more: 'More actions',
  copy: (file) => (file ? `Copy ${file} source` : 'Copy code'),
  copyLink: (file) => (file ? `Copy ${file} link` : 'Copy link'),
  viewSource: (file) => (file ? `View ${file} source` : 'View source'),
  copyMarkdown: 'Copy all files as Markdown',
  reset: 'Reset edits',
  showAll: (lines) => (lines == null ? 'Show all lines' : `Show all ${lines} lines`),
  showFewer: 'Show fewer lines',
  copied: ({ kind, file }) => {
    if (kind === 'link') return 'Link copied'
    if (kind === 'markdown') return 'Markdown copied'
    return `${file ?? 'Code'} copied`
  },
  copyFailed: ({ kind, file }) => {
    if (kind === 'link') return 'Couldn’t copy the link'
    if (kind === 'markdown') return 'Couldn’t copy the Markdown'
    return `Couldn’t copy ${file ?? 'the code'}`
  },
  copyFailedReason: 'The browser didn’t allow access to the clipboard.',
}

/** The toast bar, and the words of the toasts and code blocks below it. */
export function DocsWords({ children }: { children: React.ReactNode }) {
  return (
    <ToastProvider
      label="Notifications"
      closeLabel="Close"
      statusLabels={{
        info: 'Information',
        success: 'Success',
        warning: 'Warning',
        danger: 'Error',
      }}
      queueText={(position, total) => `${position} of ${total}`}
    >
      <CodeBlockWordsProvider words={codeBlockWords}>{children}</CodeBlockWordsProvider>
    </ToastProvider>
  )
}
