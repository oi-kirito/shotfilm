// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadFile, resolveFileDownloadUrl, setApiBase } from './api'

describe('resolveFileDownloadUrl', () => {
  beforeEach(() => {
    setApiBase(null)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (window as Window & { showSaveFilePicker?: unknown }).showSaveFilePicker
    Reflect.deleteProperty(window, 'shotfilmDesktop')
  })

  it('keeps static media outside the API prefix', () => {
    expect(resolveFileDownloadUrl('/static/generated/user/video.mp4')).toBe(
      '/static/generated/user/video.mp4',
    )
  })

  it('resolves static media against an absolute server address', () => {
    setApiBase('http://192.168.1.20:8100')

    expect(resolveFileDownloadUrl('/static/generated/user/video.mp4')).toBe(
      'http://192.168.1.20:8100/static/generated/user/video.mp4',
    )
  })

  it('still prefixes regular API endpoints', () => {
    expect(resolveFileDownloadUrl('/assets/example')).toBe(
      '/api/v1/assets/example',
    )
  })

  it('downloads the original static media bytes', async () => {
    const chunks: Uint8Array[] = []
    const picker = vi.fn().mockResolvedValue({
      createWritable: async () => ({
        write: async (chunk: Uint8Array) => chunks.push(chunk),
        close: async () => undefined,
      }),
    })
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: picker,
    })
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(new Uint8Array([1, 2, 3])))

    await expect(
      downloadFile('/static/generated/user/video.mp4', 'video.mp4'),
    ).resolves.toBe(true)
    expect(picker).toHaveBeenCalledWith({
      suggestedName: 'video.mp4',
      types: [
        {
          description: 'MP4 视频',
          accept: { 'video/mp4': ['.mp4'] },
        },
      ],
    })
    expect(fetchMock).toHaveBeenCalledWith(
      '/static/generated/user/video.mp4',
      expect.objectContaining({ cache: 'no-store' }),
    )
    expect([...chunks[0]]).toEqual([1, 2, 3])
  })

  it('uses the desktop save bridge instead of web navigation or fetching', async () => {
    setApiBase('http://127.0.0.1:8100')
    const saveDownload = vi.fn().mockResolvedValue({ canceled: false, filePath: 'D:/video.mp4' })
    Object.defineProperty(window, 'shotfilmDesktop', { configurable: true, value: { saveDownload } })
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    await expect(downloadFile('/static/video.mp4', '视频')).resolves.toBe(true)
    expect(saveDownload).toHaveBeenCalledWith(expect.objectContaining({
      url: 'http://127.0.0.1:8100/static/video.mp4', filename: '视频.mp4',
    }))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not report saving after native cancellation', async () => {
    Object.defineProperty(window, 'shotfilmDesktop', {
      configurable: true, value: { saveDownload: vi.fn().mockResolvedValue({ canceled: true }) },
    })
    await expect(downloadFile('/static/video.mp4', 'video.mp4')).resolves.toBe(false)
  })

  it('surfaces native disk or network errors', async () => {
    Object.defineProperty(window, 'shotfilmDesktop', {
      configurable: true, value: { saveDownload: vi.fn().mockRejectedValue(new Error('磁盘空间不足')) },
    })
    await expect(downloadFile('/static/video.mp4', 'video.mp4')).rejects.toThrow('磁盘空间不足')
  })

  it('uses compatible saving when a reloaded preload meets an older main process', async () => {
    Object.defineProperty(window, 'shotfilmDesktop', {
      configurable: true, value: { saveDownload: vi.fn().mockRejectedValue(
        new Error("Error invoking remote method 'files:save-download': Error: No handler registered for 'files:save-download'"),
      ) },
    })
    const write = vi.fn()
    const close = vi.fn()
    const picker = vi.fn().mockResolvedValue({
      createWritable: async () => ({ write, close }),
    })
    Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: picker })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array([4, 5, 6])))
    await expect(downloadFile('/static/video.mp4', 'video.mp4')).resolves.toBe(true)
    expect(picker).toHaveBeenCalledOnce()
    expect(write).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('gives an actionable restart message instead of an invisible download if no compatible picker exists', async () => {
    Object.defineProperty(window, 'shotfilmDesktop', {
      configurable: true, value: { saveDownload: vi.fn().mockRejectedValue(
        new Error("No handler registered for 'files:save-download'"),
      ) },
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    await expect(downloadFile('/static/video.mp4', 'video.mp4')).rejects.toThrow('等生成任务结束后')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
