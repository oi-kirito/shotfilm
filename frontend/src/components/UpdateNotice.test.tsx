// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DesktopUpdateState } from '../desktop'
import UpdateNotice from './UpdateNotice'

type UpdateListener = (state: DesktopUpdateState) => void

function desktopStub(initial: DesktopUpdateState) {
  let listener: UpdateListener = () => {}
  const downloadUpdate = vi.fn(async () => {})
  const installUpdate = vi.fn(async () => true)
  Object.defineProperty(window, 'shotfilmDesktop', {
    configurable: true,
    value: {
      getUpdateState: vi.fn(async () => initial),
      onUpdateEvent: vi.fn((next: UpdateListener) => {
        listener = next
        return () => {}
      }),
      downloadUpdate,
      installUpdate,
    },
  })
  return {
    downloadUpdate,
    installUpdate,
    emit: (state: DesktopUpdateState) => {
      act(() => listener(state))
    },
  }
}

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'shotfilmDesktop')
})

describe('UpdateNotice', () => {
  it('stays hidden while there is no update', async () => {
    desktopStub({ status: 'idle' })
    render(<UpdateNotice collapsed={false} />)
    await act(async () => {})
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('shows progress and the install action only for an active update', async () => {
    const bridge = desktopStub({ status: 'available', version: '0.1.3' })
    render(<UpdateNotice collapsed={false} />)

    const available = await screen.findByRole('button', { name: '发现新版本 0.1.3' })
    act(() => available.click())
    expect(bridge.downloadUpdate).toHaveBeenCalledOnce()

    bridge.emit({ status: 'downloading', version: '0.1.3', percent: 42 })
    const downloading = screen.getByRole('button', { name: '正在下载 42%' })
    expect((downloading as HTMLButtonElement).disabled).toBe(true)

    bridge.emit({ status: 'downloaded', version: '0.1.3' })
    act(() => screen.getByRole('button', { name: '重启并安装' }).click())
    expect(bridge.installUpdate).toHaveBeenCalledOnce()
  })
})
