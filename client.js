/**
 * Browser half of @local/session-delete.
 *
 * Adds a danger action to each Session's shared context menu, asks for an
 * explicit confirmation in a body-portaled modal, then invokes the Host's
 * sessionDeleter/delete Remote. The Host delegates the actual deletion to the
 * shipped WorkspaceRegistry (which clears the open conversation when it is
 * current). Transport or partial-delete outcomes are retried once and reported
 * as uncertain rather than falsely claiming that nothing was removed. Cleanup
 * warnings become a persistent, localized dialog instead of a disappearing toast.
 *
 * No Harness Client package is imported: React and react-dom are supplied by
 * the page's module loader. All visible copy routes through ctx.locale, and
 * all styling uses the theme tokens exposed by the live Theme inspector.
 */
window.__ModuleLoader__.load({
  id: '@local/session-delete',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useSyncExternalStore, useEffect, useRef } = React

    const NS = 'sessionDelete'
    const ENDPOINT = 'sessionDeleter/delete'
    const RPC_TIMEOUT_MS = 40_000

    // Structured Host refusals that are proven to happen before the log is
    // removed. Anything else (transport, gateway, delete_failed, unknown) may
    // have committed or partially removed data and must be worded as uncertain.
    const DEFINITIVE_FAILURES = new Set([
      'invalid_id',
      'storage_unavailable',
      'live_session_unsupported',
      'storage_error',
      'not_found',
      'storage_missing',
      'flush_failed',
      'unsupported_backend',
      'storage_mismatch',
      'dispose_unavailable',
      'dispose_failed',
      'dispose_timeout',
      'registry_unavailable',
      'storage_busy',
      'release_timeout',
      'subagent_owned',
    ])

    const DICTIONARIES = {
      en: {
        'menu.delete': 'Delete session…',
        'confirm.title': 'Delete session?',
        'confirm.desc': 'The session “{title}” will be permanently deleted from disk. This cannot be undone.',
        'confirm.untitled': 'Untitled session',
        'confirm.note': 'The conversation log and its workspace, archive and pin entries will be removed, together with owned subagent and side-conversation sessions. Other sessions and shared attachments are kept; the search index catches up on the next search.',
        'confirm.workspace': 'Workspace',
        'confirm.activity': 'Last activity',
        'confirm.id': 'Session ID',
        'confirm.unknownWorkspace': 'Ungrouped',
        'confirm.cancel': 'Cancel',
        'confirm.action': 'Delete forever',
        'confirm.running': 'Deleting…',
        'confirm.close': 'Close dialog',
        'toast.deleted': 'Session deleted',
        'toast.alreadyDeleted': 'Session already deleted',
        'error.generic': 'Could not delete the session. Its conversation log was not removed.',
        'error.unsupported_backend': 'Deletion is available only for the JSONL session store.',
        'error.live': 'Could not stop the active session safely. Close it and try again.',
        'error.invalid_id': 'The session identifier is invalid.',
        'error.registry_unavailable': 'This version of DeepSeek Harness cannot delete sessions through this plugin.',
        'error.storage_busy': 'Another process is still using this session. Nothing was deleted. Close it or restart DeepSeek Harness, then try again.',
        'error.release_timeout': 'The session’s running work did not stop in time. Nothing was deleted. Stop it or restart DeepSeek Harness, then try again.',
        'error.subagent_owned': 'This subagent session belongs to a parent session. Delete the parent session instead.',
        'error.uncertain': 'Could not confirm the deletion. Check whether the session is still in the list: if it is gone, the log was removed; if it remains, try again.',
        'error.cleanupFailed': 'Could not retry cleanup. The conversation log has already been removed.',
        'error.cleanupUncertain': 'Could not confirm cleanup of the remaining records. The conversation log has already been removed; try again.',
        'error.detail': 'Details: {message}',
        'warning.title': 'Session deleted, but cleanup is incomplete',
        'warning.desc': 'The conversation log was removed, but these related records need attention:',
        'warning.ok': 'Got it',
        'warning.storageStillListed': 'The session store still reports the deleted session. Restart DeepSeek Harness and check the list again.',
        'warning.storageVerifyFailed': 'The session store could not be verified after deletion.',
        'warning.cacheFailed': 'The cached session data could not be removed. This is derived data and does not contain the conversation log.',
        'warning.workspaceFailed': 'The session could not be removed from workspace accounting. Restart the app; if the row remains, delete it again.',
        'warning.archiveFailed': 'The session could not be removed from the archive. Unarchive and delete it again if it reappears.',
        'warning.pinFailed': 'The session pin could not be cleared.',
        'warning.other': 'Some related data could not be cleaned up.',
        'warning.retry': 'Retry cleanup',
        'warning.running': 'Retrying cleanup…',
        'toast.cleaned': 'Related data cleaned up',
      },
      ru: {
        'menu.delete': 'Удалить сессию…',
        'confirm.title': 'Удалить сессию?',
        'confirm.desc': 'Сессия «{title}» будет удалена с диска без возможности восстановления.',
        'confirm.untitled': 'Сессия без названия',
        'confirm.note': 'Журнал переписки и записи в рабочей области, архиве и закреплённых будут удалены вместе с дочерними сессиями субагентов и боковых диалогов. Остальные сессии и общие вложения сохранятся; поисковый индекс обновится при следующем поиске.',
        'confirm.workspace': 'Рабочая область',
        'confirm.activity': 'Последняя активность',
        'confirm.id': 'ID сессии',
        'confirm.unknownWorkspace': 'Без рабочей области',
        'confirm.cancel': 'Отмена',
        'confirm.action': 'Удалить навсегда',
        'confirm.running': 'Удаление…',
        'confirm.close': 'Закрыть окно',
        'toast.deleted': 'Сессия удалена',
        'toast.alreadyDeleted': 'Сессия уже была удалена',
        'error.generic': 'Не удалось удалить сессию. Журнал переписки не был удалён.',
        'error.unsupported_backend': 'Удаление поддерживается только для JSONL-хранилища сессий.',
        'error.live': 'Не удалось безопасно остановить активную сессию. Закройте её и повторите попытку.',
        'error.invalid_id': 'Некорректный идентификатор сессии.',
        'error.registry_unavailable': 'Эта версия DeepSeek Harness не предоставляет удаление сессий для плагина.',
        'error.storage_busy': 'Сессию всё ещё использует другой процесс. Ничего не удалено. Закройте её или перезапустите DeepSeek Harness и повторите попытку.',
        'error.release_timeout': 'Работа сессии не успела остановиться вовремя. Ничего не удалено. Остановите её или перезапустите DeepSeek Harness и повторите попытку.',
        'error.subagent_owned': 'Эта сессия субагента принадлежит родительской сессии. Удалите родительскую сессию.',
        'error.uncertain': 'Не удалось подтвердить результат удаления. Проверьте, осталась ли сессия в списке: если она исчезла, журнал удалён; если осталась — повторите попытку.',
        'error.cleanupFailed': 'Не удалось повторить очистку. Журнал переписки уже удалён.',
        'error.cleanupUncertain': 'Не удалось подтвердить очистку оставшихся записей. Журнал переписки уже удалён; повторите попытку.',
        'error.detail': 'Подробности: {message}',
        'warning.title': 'Сессия удалена, но очистка завершилась не полностью',
        'warning.desc': 'Журнал переписки удалён, но эти связанные данные требуют внимания:',
        'warning.ok': 'Понятно',
        'warning.storageStillListed': 'Хранилище всё ещё сообщает об удалённой сессии. Перезапустите DeepSeek Harness и проверьте список.',
        'warning.storageVerifyFailed': 'Не удалось проверить хранилище после удаления.',
        'warning.cacheFailed': 'Не удалось удалить кэш сессии. Это производные данные, журнал переписки в них не входит.',
        'warning.workspaceFailed': 'Не удалось убрать сессию из учёта рабочей области. Перезапустите приложение; если строка осталась, удалите её ещё раз.',
        'warning.archiveFailed': 'Не удалось убрать сессию из архива. Если она снова появится, разархивируйте и удалите её повторно.',
        'warning.pinFailed': 'Не удалось снять закрепление сессии.',
        'warning.other': 'Не удалось полностью очистить связанные данные.',
        'warning.retry': 'Повторить очистку',
        'warning.running': 'Повторная очистка…',
        'toast.cleaned': 'Связанные данные очищены',
      },
    }

    const STYLE = `
.sd-root {
  position: fixed;
  inset: 0;
  z-index: 1100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  box-sizing: border-box;
  pointer-events: auto;
  font-family: inherit;
}
.sd-mask {
  position: absolute;
  inset: 0;
  background: var(--dsw-alias-bg-base);
  opacity: 0.72;
  backdrop-filter: blur(4px);
  animation: sd-fade 150ms ease-out;
}
.sd-dialog {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: min(440px, 100%);
  max-height: calc(100vh - 48px);
  overflow: hidden;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 16px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  animation: sd-rise 170ms ease-out;
  outline: none;
}
.sd-dialog:focus { outline: none; }
.sd-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 24px 24px 8px;
  overflow-y: auto;
}
.sd-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.sd-heading {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
  margin: 0;
  font-size: 16px;
  line-height: 24px;
  font-weight: 560;
  color: var(--dsw-alias-label-primary);
}
.sd-heading-icon {
  flex: none;
  display: inline-flex;
  margin-top: 3px;
  color: var(--dsw-alias-state-error-primary);
}
.sd-heading-warn { color: var(--dsw-alias-state-warn-primary); }
.sd-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  margin: -4px -6px 0 0;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.sd-close:hover:not(:disabled) {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
}
.sd-close:disabled { opacity: 0.45; cursor: not-allowed; }
.sd-text {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.sd-note {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.sd-meta {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  line-height: 18px;
}
.sd-meta-row {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}
.sd-meta-label {
  flex: none;
  width: 126px;
  color: var(--dsw-alias-label-secondary);
}
.sd-meta-value {
  flex: 1;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.sd-meta-sub {
  display: block;
  margin-top: 1px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  line-height: 16px;
  overflow-wrap: anywhere;
}
.sd-mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; line-height: 17px; }
.sd-error {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 2px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-state-error-primary);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 19px;
  overflow-wrap: anywhere;
}
.sd-error-title { color: var(--dsw-alias-state-error-primary); font-weight: 550; }
.sd-error-detail { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 17px; }
.sd-warning-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.sd-warning-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 9px 11px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 13px;
  line-height: 19px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}
.sd-warning-detail { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 17px; }
.sd-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 16px 24px 24px;
}
.sd-status {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-right: auto;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.sd-spinner {
  width: 14px;
  height: 14px;
  box-sizing: border-box;
  border: 2px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: sd-spin 800ms linear infinite;
}
.sd-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 36px;
  padding: 0 14px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 9px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.sd-button:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-1); }
.sd-button:disabled { opacity: 0.5; cursor: not-allowed; }
.sd-button.sd-danger {
  border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
}
.sd-button.sd-retry {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}
.sd-button:focus-visible,
.sd-close:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
.sd-toast {
  position: fixed;
  left: 50%;
  bottom: 24px;
  z-index: 1200;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: min(520px, calc(100vw - 32px));
  padding: 10px 14px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-overlay);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  pointer-events: none;
  transform: translateX(-50%);
  animation: sd-toast-in 180ms ease-out;
}
.sd-toast-icon { flex: none; display: inline-flex; color: var(--dsw-alias-state-success-primary); }
@keyframes sd-fade { from { opacity: 0; } to { opacity: 0.72; } }
@keyframes sd-rise { from { opacity: 0; transform: translateY(6px) scale(0.985); } to { opacity: 1; transform: translateY(0) scale(1); } }
@keyframes sd-toast-in { from { opacity: 0; transform: translate(-50%, 6px); } to { opacity: 1; transform: translate(-50%, 0); } }
@keyframes sd-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .sd-mask, .sd-dialog, .sd-toast, .sd-spinner { animation: none; }
  .sd-toast { transform: translateX(-50%); }
}
@media (max-width: 480px) {
  .sd-root { padding: 16px; }
  .sd-body { padding: 20px 18px 8px; }
  .sd-footer { padding: 14px 18px 20px; flex-wrap: wrap; }
  .sd-status { flex-basis: 100%; }
  .sd-meta-row { flex-direction: column; gap: 1px; }
  .sd-meta-label { width: auto; }
}
`

    function createStore(initial) {
      let value = initial
      const listeners = new Set()
      return {
        get: () => value,
        set(next) {
          if (Object.is(next, value)) return
          value = next
          for (const listener of [...listeners]) {
            try { listener() } catch (error) { console.error('[session-delete] store listener failed', error) }
          }
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }
    }

    function messageOf(error) {
      return error instanceof Error ? error.message : String(error)
    }

    function TrashIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
      },
        h('path', { d: 'M2.5 4.5h11', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        h('path', { d: 'M6 4.5V3.2c0-.39.31-.7.7-.7h2.6c.39 0 .7.31.7.7v1.3', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' }),
        h('path', { d: 'M3.8 4.7l.6 7.8c.05.66.6 1.2 1.27 1.2h4.66c.67 0 1.22-.54 1.27-1.2l.6-7.8', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' }),
        h('path', { d: 'M6.6 7v4M9.4 7v4', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
      )
    }

    function CloseIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M3 3l8 8M11 3l-8 8', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
      )
    }

    function CheckIcon() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M3.2 8.4l3.1 3.1 6.5-7', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    function WarningIcon() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M8 2.2l6 10.6H2L8 2.2z', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' }),
        h('path', { d: 'M8 6.2v3.4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('circle', { cx: 8, cy: 11.3, r: 0.8, fill: 'currentColor' }),
      )
    }

    return {
      inject: ['slots', 'contextMenus', 'locale', 'connection', 'workspaces', 'sessions'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'session-delete: dictionaries')
        const t = ctx.locale.bind(NS)
        let toastSeq = 0
        const store = createStore({ request: null, running: false, error: null, toast: null, warningNotice: null })

        const formatTimestamp = (value, locale) => {
          if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
          try {
            return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(value)
          } catch {
            return new Date(value).toLocaleString()
          }
        }

        const localizedWarning = (warning) => {
          const code = warning !== null && typeof warning === 'object' ? warning.code : ''
          const raw = warning !== null && typeof warning === 'object'
            ? (typeof warning.message === 'string' ? warning.message : '')
            : (typeof warning === 'string' ? warning : '')
          if (code === 'storage_still_listed') return { title: t('warning.storageStillListed'), detail: null }
          if (code === 'storage_verification_failed') return { title: t('warning.storageVerifyFailed'), detail: raw || null }
          if (code === 'cache_cleanup_failed') return { title: t('warning.cacheFailed'), detail: raw || null }
          if (code === 'workspace_cleanup_failed') return { title: t('warning.workspaceFailed'), detail: raw || null }
          if (code === 'archive_cleanup_failed') return { title: t('warning.archiveFailed'), detail: raw || null }
          if (code === 'pin_cleanup_failed') return { title: t('warning.pinFailed'), detail: raw || null }
          return { title: t('warning.other'), detail: raw || null }
        }

        const localizedError = (result, { uncertain, cleanupOnly = false }) => {
          const raw = typeof result.message === 'string' && result.message.length > 0 ? result.message : null
          const details = []
          if (raw !== null) details.push(t('error.detail', { message: raw }))
          if (uncertain) {
            return {
              message: t(cleanupOnly ? 'error.cleanupUncertain' : 'error.uncertain'),
              detail: details.length > 0 ? details.join(' ') : null,
            }
          }
          if (cleanupOnly) {
            return { message: t('error.cleanupFailed'), detail: details.length > 0 ? details.join(' ') : null }
          }
          let key = 'error.generic'
          if (result.code === 'unsupported_backend') key = 'error.unsupported_backend'
          else if (result.code === 'invalid_id') key = 'error.invalid_id'
          else if (result.code === 'registry_unavailable') key = 'error.registry_unavailable'
          else if (result.code === 'storage_busy') key = 'error.storage_busy'
          else if (result.code === 'release_timeout') key = 'error.release_timeout'
          else if (result.code === 'subagent_owned') key = 'error.subagent_owned'
          else if (result.code === 'dispose_unavailable' || result.code === 'dispose_failed' || result.code === 'dispose_timeout'
            || result.code === 'live_session_unsupported' || result.code === 'flush_failed') key = 'error.live'
          return { message: t(key), detail: details.length > 0 ? details.join(' ') : null }
        }

        const openConfirm = (sessionId, displayTitle) => {
          if (store.get().request !== null) return
          const title = typeof displayTitle === 'string' && displayTitle.trim().length > 0
            ? displayTitle.trim()
            : t('confirm.untitled')
          const list = ctx.sessions.list.getSnapshot()
          const summary = list.byId[sessionId]
          const workspace = ctx.workspaces.list.getSnapshot().items.find(item => item.sessionIds.includes(sessionId))
          store.set({
            request: {
              sessionId,
              displayTitle: title,
              workspaceTitle: workspace?.title ?? null,
              workspacePath: workspace?.path ?? summary?.cwd ?? null,
              updatedAt: typeof summary?.updatedAt === 'number' ? summary.updatedAt : null,
            },
            running: false,
            error: null,
            toast: null,
            warningNotice: null,
          })
        }

        const closeConfirm = () => {
          const current = store.get()
          if (current.running || current.request === null) return
          store.set({ ...current, request: null, running: false, error: null })
        }

        const closeWarning = () => {
          const current = store.get()
          if (current.warningNotice === null || current.warningNotice.running) return
          store.set({ ...current, warningNotice: null })
        }

        const callDelete = async (sessionId) => {
          const controller = new AbortController()
          let timedOut = false
          const timer = setTimeout(() => { timedOut = true; controller.abort() }, RPC_TIMEOUT_MS)
          try {
            const response = await ctx.connection.rpc.call(
              '/api', ENDPOINT, { args: { sessionId } }, controller.signal,
            )
            if (response === null || typeof response !== 'object') {
              return { ok: false, code: 'gateway/internal', message: 'Empty response from the Host.' }
            }
            if (response.ok === true) {
              const value = response.value
              if (value !== null && typeof value === 'object' && typeof value.ok === 'boolean') return value
              return { ok: false, code: 'gateway/internal', message: 'Unexpected response shape from the Host.' }
            }
            const error = response.error
            return {
              ok: false,
              code: error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'gateway/internal',
              message: error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : '',
            }
          } catch (error) {
            return {
              ok: false,
              code: timedOut ? 'timeout' : 'network',
              message: timedOut ? `No response within ${Math.round(RPC_TIMEOUT_MS / 1000)} s.` : messageOf(error),
            }
          } finally {
            clearTimeout(timer)
          }
        }

        const confirmDelete = async () => {
          const snapshot = store.get()
          const request = snapshot.request
          if (request === null || snapshot.running) return
          const sessionId = request.sessionId
          store.set({ ...snapshot, running: true, error: null, toast: null, warningNotice: null })

          let uncertainSeen = false
          let result = await callDelete(sessionId)
          // One idempotent retry resolves a lost success response and transient
          // transport failures. A definitive refusal is never retried.
          if (result.ok !== true && !DEFINITIVE_FAILURES.has(result.code)) {
            uncertainSeen = true
            result = await callDelete(sessionId)
          }

          if (result.ok === true) {
            const warnings = Array.isArray(result.warnings) ? result.warnings : []
            const notice = warnings.length > 0
              ? { sessionId, items: warnings.map(localizedWarning), running: false, error: null }
              : null
            store.set({
              request: null,
              running: false,
              error: null,
              toast: notice === null ? {
                seq: ++toastSeq,
                message: t(result.alreadyGone === true ? 'toast.alreadyDeleted' : 'toast.deleted'),
              } : null,
              warningNotice: notice,
            })
            return
          }

          // Uncertainty is sticky across attempts: if the first attempt could
          // have removed or partially removed the log, a later definitive-looking
          // refusal (for example a damaged store failing stat) must not turn the
          // dialog back into a claim that nothing was removed.
          const uncertain = uncertainSeen || !DEFINITIVE_FAILURES.has(result.code)
          store.set({
            ...store.get(),
            running: false,
            error: localizedError(result, { uncertain }),
          })
        }

        const retryCleanup = async () => {
          const notice = store.get().warningNotice
          if (notice === null || notice.running) return
          store.set({ ...store.get(), warningNotice: { ...notice, running: true, error: null } })
          const sessionId = notice.sessionId
          let uncertainSeen = false
          let result = await callDelete(sessionId)
          if (result.ok !== true && !DEFINITIVE_FAILURES.has(result.code)) {
            uncertainSeen = true
            result = await callDelete(sessionId)
          }
          if (result.ok === true) {
            const warnings = Array.isArray(result.warnings) ? result.warnings : []
            if (warnings.length > 0) {
              store.set({
                ...store.get(),
                warningNotice: {
                  sessionId,
                  items: warnings.map(localizedWarning),
                  running: false,
                  error: null,
                },
              })
            } else {
              store.set({
                ...store.get(),
                warningNotice: null,
                toast: { seq: ++toastSeq, message: t('toast.cleaned') },
              })
            }
            return
          }
          const uncertain = uncertainSeen || !DEFINITIVE_FAILURES.has(result.code)
          const error = localizedError(result, {
            uncertain,
            cleanupOnly: true,
          })
          const current = store.get().warningNotice
          if (current !== null) {
            store.set({
              ...store.get(),
              warningNotice: { ...current, running: false, error },
            })
          }
        }

        function Overlay() {
          const state = useSyncExternalStore(store.subscribe, store.get, store.get)
          // Subscribing keeps our copy in sync when the user changes the app language.
          useSyncExternalStore(
            listener => ctx.locale.subscribe(listener),
            () => ctx.locale.getSnapshot(),
            () => ctx.locale.getSnapshot(),
          )
          const { request, running, error, toast, warningNotice } = state
          const dialogRef = useRef(null)
          const restoreFocusRef = useRef(null)
          const activeKey = request !== null
            ? `confirm:${request.sessionId}`
            : warningNotice !== null ? 'warnings' : null
          const locale = ctx.locale.getSnapshot().active

          useEffect(() => {
            if (toast === null) return undefined
            const sequence = toast.seq
            const timer = setTimeout(() => {
              const current = store.get()
              if (current.toast !== null && current.toast.seq === sequence) store.set({ ...current, toast: null })
            }, 4500)
            return () => clearTimeout(timer)
          }, [toast?.seq])

          useEffect(() => {
            if (activeKey === null) return undefined
            restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
            const focusTimer = setTimeout(() => {
              const dialog = dialogRef.current
              const initial = dialog?.querySelector('[data-sd-initial]') ?? dialog
              if (initial instanceof HTMLElement) initial.focus()
            }, 0)
            const onKeyDown = (event) => {
              const current = store.get()
              if (current.request === null && current.warningNotice === null) return
              if (event.key === 'Escape' && !event.shiftKey) {
                if (current.request !== null) {
                  if (current.running) return
                  event.preventDefault()
                  event.stopPropagation()
                  closeConfirm()
                } else if (current.warningNotice !== null) {
                  if (current.warningNotice.running) return
                  event.preventDefault()
                  event.stopPropagation()
                  closeWarning()
                }
                return
              }
              if (event.key !== 'Tab') return
              const dialog = dialogRef.current
              if (dialog === null) return
              const items = [...dialog.querySelectorAll('button:not(:disabled)')]
              if (items.length === 0) {
                event.preventDefault()
                dialog.focus()
                return
              }
              const first = items[0]
              const last = items[items.length - 1]
              const active = document.activeElement
              if (!dialog.contains(active)) {
                event.preventDefault()
                first.focus()
              } else if (event.shiftKey && active === first) {
                event.preventDefault()
                last.focus()
              } else if (!event.shiftKey && active === last) {
                event.preventDefault()
                first.focus()
              }
            }
            document.addEventListener('keydown', onKeyDown, true)
            return () => {
              clearTimeout(focusTimer)
              document.removeEventListener('keydown', onKeyDown, true)
              const previous = restoreFocusRef.current
              if (previous !== null && previous.isConnected) {
                try { previous.focus({ preventScroll: true }) } catch {}
              } else {
                // The deleted row (and its menu trigger) may be gone. Hand
                // keyboard focus back to the composer instead of document.body.
                const composer = document.querySelector('[contenteditable="true"], textarea')
                if (composer instanceof HTMLElement) {
                  try { composer.focus({ preventScroll: true }) } catch {}
                }
              }
            }
          }, [activeKey])

          useEffect(() => {
            if (error === null || running) return
            const timer = setTimeout(() => {
              const initial = dialogRef.current?.querySelector('[data-sd-initial]')
              if (initial instanceof HTMLElement) initial.focus()
            }, 0)
            return () => clearTimeout(timer)
          }, [error])

          useEffect(() => {
            if (warningNotice === null || warningNotice.running) return undefined
            const timer = setTimeout(() => {
              const initial = dialogRef.current?.querySelector('[data-sd-initial]')
              if (initial instanceof HTMLElement) initial.focus()
            }, 0)
            return () => clearTimeout(timer)
          }, [warningNotice?.running])

          const toastNode = toast === null ? null : createPortal(
            h('div', { className: 'sd-toast', role: 'status', 'aria-live': 'polite' },
              h('span', { className: 'sd-toast-icon' }, h(CheckIcon)),
              h('span', null, toast.message),
            ),
            document.body,
          )

          const warningNode = warningNotice === null ? null : createPortal(
            h('div', { className: 'sd-root', role: 'presentation' },
              h('div', { className: 'sd-mask', 'aria-hidden': true, onClick: closeWarning }),
              h('div', {
                ref: dialogRef,
                className: 'sd-dialog',
                role: 'dialog',
                'aria-modal': 'true',
                'aria-labelledby': 'sd-warning-title',
                'aria-describedby': 'sd-warning-desc',
                tabIndex: -1,
              },
                h('div', { className: 'sd-body' },
                  h('div', { className: 'sd-header' },
                    h('h2', { id: 'sd-warning-title', className: 'sd-heading' },
                      h('span', { className: 'sd-heading-icon sd-heading-warn' }, h(WarningIcon)),
                      t('warning.title'),
                    ),
                    h('button', {
                      type: 'button',
                      className: 'sd-close',
                      'aria-label': t('confirm.close'),
                      disabled: warningNotice.running,
                      onClick: closeWarning,
                    }, h(CloseIcon)),
                  ),
                  h('p', { id: 'sd-warning-desc', className: 'sd-text' }, t('warning.desc')),
                  h('ul', { className: 'sd-warning-list' },
                    warningNotice.items.map((warning, index) => h('li', { key: index, className: 'sd-warning-item' },
                      h('span', null, warning.title),
                      warning.detail === null ? null : h('span', { className: 'sd-warning-detail' }, warning.detail),
                    )),
                  ),
                  warningNotice.error === null ? null : h('div', { className: 'sd-error', role: 'alert' },
                    h('span', { className: 'sd-error-title' }, warningNotice.error.message),
                    warningNotice.error.detail === null ? null : h('span', { className: 'sd-error-detail' }, warningNotice.error.detail),
                  ),
                ),
                h('div', { className: 'sd-footer' },
                  warningNotice.running ? h('span', { className: 'sd-status', role: 'status', 'aria-live': 'polite' },
                    h('span', { className: 'sd-spinner', 'aria-hidden': true }),
                    t('warning.running'),
                  ) : null,
                  h('button', {
                    type: 'button',
                    className: 'sd-button',
                    'data-sd-initial': true,
                    disabled: warningNotice.running,
                    onClick: closeWarning,
                  }, t('warning.ok')),
                  h('button', {
                    type: 'button',
                    className: 'sd-button sd-retry',
                    disabled: warningNotice.running,
                    onClick: () => { void retryCleanup() },
                  }, t('warning.retry')),
                ),
              ),
            ),
            document.body,
          )

          const activity = request === null ? null : formatTimestamp(request.updatedAt, locale)
          const modalNode = request === null ? null : createPortal(
            h('div', { className: 'sd-root', role: 'presentation' },
              h('div', { className: 'sd-mask', 'aria-hidden': true, onClick: closeConfirm }),
              h('div', {
                ref: dialogRef,
                className: 'sd-dialog',
                role: 'dialog',
                'aria-modal': 'true',
                'aria-labelledby': 'sd-title',
                'aria-describedby': 'sd-desc sd-note',
                tabIndex: -1,
              },
                h('div', { className: 'sd-body' },
                  h('div', { className: 'sd-header' },
                    h('h2', { id: 'sd-title', className: 'sd-heading' },
                      h('span', { className: 'sd-heading-icon' }, h(TrashIcon, { size: 18 })),
                      t('confirm.title'),
                    ),
                    h('button', {
                      type: 'button',
                      className: 'sd-close',
                      'aria-label': t('confirm.close'),
                      disabled: running,
                      onClick: closeConfirm,
                    }, h(CloseIcon)),
                  ),
                  h('p', { id: 'sd-desc', className: 'sd-text' },
                    t('confirm.desc', { title: request.displayTitle }),
                  ),
                  h('div', { className: 'sd-meta' },
                    h('div', { className: 'sd-meta-row' },
                      h('span', { className: 'sd-meta-label' }, t('confirm.workspace')),
                      h('span', { className: 'sd-meta-value' },
                        request.workspaceTitle ?? request.workspacePath ?? t('confirm.unknownWorkspace'),
                        request.workspaceTitle !== null && request.workspacePath !== null && request.workspacePath !== request.workspaceTitle
                          ? h('span', { className: 'sd-meta-sub' }, request.workspacePath)
                          : null,
                      ),
                    ),
                    activity === null ? null : h('div', { className: 'sd-meta-row' },
                      h('span', { className: 'sd-meta-label' }, t('confirm.activity')),
                      h('span', { className: 'sd-meta-value' }, activity),
                    ),
                    h('div', { className: 'sd-meta-row' },
                      h('span', { className: 'sd-meta-label' }, t('confirm.id')),
                      h('span', { className: 'sd-meta-value sd-mono' }, request.sessionId),
                    ),
                  ),
                  h('p', { id: 'sd-note', className: 'sd-note' }, t('confirm.note')),
                  error === null ? null : h('div', { className: 'sd-error', role: 'alert' },
                    h('span', { className: 'sd-error-title' }, error.message),
                    error.detail === null ? null : h('span', { className: 'sd-error-detail' }, error.detail),
                  ),
                ),
                h('div', { className: 'sd-footer' },
                  running ? h('span', { className: 'sd-status', role: 'status', 'aria-live': 'polite' },
                    h('span', { className: 'sd-spinner', 'aria-hidden': true }),
                    t('confirm.running'),
                  ) : null,
                  h('button', {
                    type: 'button',
                    className: 'sd-button',
                    'data-sd-initial': true,
                    disabled: running,
                    onClick: closeConfirm,
                  }, t('confirm.cancel')),
                  h('button', {
                    type: 'button',
                    className: 'sd-button sd-danger',
                    disabled: running,
                    onClick: () => { void confirmDelete() },
                  }, t('confirm.action')),
                ),
              ),
            ),
            document.body,
          )

          return h(React.Fragment, null,
            h('style', null, STYLE),
            toastNode,
            warningNode,
            modalNode,
          )
        }

        ctx.effect(() => ctx.contextMenus.register({
          id: 'session.delete',
          target: 'session',
          order: 700,
          observe: () => [ctx.locale],
          resolve: target => [{
            id: 'delete',
            label: t('menu.delete'),
            icon: { key: 'session-delete.trash' },
            danger: true,
            separatorBefore: true,
            afterContent: true,
            run: () => openConfirm(target.sessionId, target.displayTitle),
          }],
        }), 'session-delete: context menu')

        ctx.slots.inject('contextMenu.icon', () => ctx.slots.register(
          { name: 'contextMenu.icon', key: 'session-delete.trash' },
          TrashIcon,
        ))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register(
          { name: 'shell.overlay', id: 'session-delete-overlay', order: 900 },
          Overlay,
        ))
      },
    }
  },
})
