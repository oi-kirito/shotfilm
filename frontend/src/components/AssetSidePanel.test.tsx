// @vitest-environment jsdom
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { get, post } from '../lib/api'
import type { ProjectAsset } from '../lib/types'
import AssetSidePanel, { SHEET_MODEL } from './AssetSidePanel'

vi.mock('../lib/api', async (original) => ({
  ...await original<typeof import('../lib/api')>(), get: vi.fn(), patch: vi.fn().mockResolvedValue({ asset: {} }), post: vi.fn(),
}))
vi.mock('../lib/store', () => ({ useToast: () => ({ push: vi.fn(), err: vi.fn() }), useAsk: vi.fn() }))
vi.mock('./ModelPicker', () => ({ default: () => null }))

afterEach(() => { cleanup(); vi.clearAllMocks() })

function Panel() {
  const [size, setSize] = useState('1K')
  const asset: ProjectAsset = {
    id: 'a', project_id: 'p', kind: 'character', name: '测试', ref_urls: [], status: 'pending',
    description: null, image_url: null, asset_id: null, episode_indexes: [], prompt: null, sort_order: 0,
    audio_text: null, voice_key: null, voice_source: null, audio_status: 'pending', audio_url: null,
    audio_seconds: null, audio_asset_id: null, created_at: null,
  }
  return <AssetSidePanel projectId="p" asset={asset} role="" running={false} voices={[]}
    imageModel={SHEET_MODEL} onImageModel={vi.fn()} sheetSize={size} setSheetSize={setSize}
    onSaved={vi.fn()} onDeleted={vi.fn()} />
}

it.each([['1K', '1536×864'], ['4K', '3840×2160']])('角色板按 %s 提交固定横幅', async (tier, pixels) => {
  vi.mocked(get).mockResolvedValue({ prompt: '角色三视图' })
  render(<Panel />)
  const quality = screen.getByTitle('画质与比例（实际出图 1536×864）')
  if (tier === '4K') {
    fireEvent.click(quality)
    fireEvent.click(screen.getByText('4K'))
  }
  expect(quality.textContent).toContain(pixels)
  const button = screen.getByText('生成素材图') as HTMLButtonElement
  await waitFor(() => expect(button.disabled).toBe(false))
  fireEvent.click(button)
  await waitFor(() => expect(post).toHaveBeenCalledOnce())
  const params = new URLSearchParams(String(vi.mocked(post).mock.calls[0][0]).split('?')[1])
  expect(params.get('model_str')).toBe(SHEET_MODEL)
  expect(params.get('size')).toBe(tier)
  expect(params.get('ratio')).toBe('16:9')
})
