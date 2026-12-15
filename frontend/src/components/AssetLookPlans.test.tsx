// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { get, put } from '../lib/api'
import type { ProjectAsset } from '../lib/types'
import AssetLookPlans from './AssetLookPlans'

vi.mock('../lib/api', async (original) => ({
  ...await original<typeof import('../lib/api')>(), get: vi.fn(), put: vi.fn(),
}))
vi.mock('../lib/store', () => ({ useToast: () => ({ ok: vi.fn(), err: vi.fn() }) }))

it('loads missing voices and saves the selected stage without changing the other stage', async () => {
  const plans = ['幼年', '少年'].map((label, i) => ({
    id: String(i), label, desc: '', from_episode: i + 1, look_id: null, voice_key: 'child',
  }))
  const asset = { id: 'lu', kind: 'character', name: '陆云', look_plans: plans } as ProjectAsset
  const updated = { ...asset, look_plans: [plans[0], { ...plans[1], voice_key: 'male_young' }] }
  vi.mocked(get).mockResolvedValue({ items: [{ name: '青年男声', key: 'male_young' }] })
  vi.mocked(put).mockRejectedValueOnce(new Error('暂时无法保存')).mockResolvedValue({ asset: updated })
  const saved = vi.fn()
  const view = render(<AssetLookPlans projectId="p" asset={asset} onSaved={saved} />)
  fireEvent.click(screen.getByRole('button', { name: '更换少年的声音' }))
  fireEvent.click(await screen.findByText('青年男声'))
  fireEvent.click(screen.getByRole('button', { name: '确认绑定' }))
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: '确认绑定' }).disabled).toBe(false))
  expect(saved).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '确认绑定' }))
  await waitFor(() => expect(saved).toHaveBeenCalledWith(updated))
  expect(put).toHaveBeenCalledWith('/projects/p/assets/lu/look-plans', { plans: updated.look_plans, base_plans: plans })
  view.rerender(<AssetLookPlans projectId="p" asset={updated} onSaved={saved} />)
  expect(screen.getByRole('button', { name: '更换少年的声音' }).textContent).toContain('青年男声')
})

it('edits a complete episode number, cancels, and retries a failed save', async () => {
  const plans = ['童年', '成年'].map((label, i) => ({
    id: String(i), label, desc: '', from_episode: i + 1, look_id: null, voice_key: null,
  }))
  const asset = { id: 'a', kind: 'character', name: '主角', look_plans: plans } as ProjectAsset
  const updated = { ...asset, look_plans: [plans[0], { ...plans[1], from_episode: 12 }] }
  vi.mocked(put).mockReset().mockRejectedValueOnce(new Error('保存失败')).mockResolvedValue({ asset: updated })
  const saved = vi.fn()
  const view = render(<AssetLookPlans projectId="p" asset={asset} onSaved={saved} />)
  const field = screen.getByRole<HTMLInputElement>('spinbutton', { name: '成年起始集' })
  const change = (value: string) => fireEvent.change(field, { target: { value } })
  change('')
  change('1')
  change('12')
  expect(put).not.toHaveBeenCalled()
  fireEvent.keyDown(field, { key: 'Escape' })
  expect(field.value).toBe('2')
  for (const invalid of ['', '0', '2.5']) {
    change(invalid)
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(put).not.toHaveBeenCalled()
  }
  change('12')
  fireEvent.keyDown(field, { key: 'Enter' })
  await waitFor(() => expect(field.disabled).toBe(false))
  expect(put).toHaveBeenCalledTimes(1)
  expect(field.value).toBe('12')
  expect(saved).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '保存成年起始集' }))
  await waitFor(() => expect(saved).toHaveBeenCalledWith(updated))
  expect(put).toHaveBeenLastCalledWith('/projects/p/assets/a/look-plans', { plans: updated.look_plans, base_plans: plans })
  view.rerender(<AssetLookPlans projectId="p" asset={updated} onSaved={saved} />)
  expect(field.value).toBe('12')
  expect(screen.queryByRole('button', { name: '保存成年起始集' })).toBeNull()
})
