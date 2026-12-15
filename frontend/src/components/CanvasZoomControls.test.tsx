// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRef } from 'react'
import CanvasZoomControls from './CanvasZoomControls'

afterEach(cleanup)

function setup(hasSelection = true) {
  const onZoom = vi.fn()
  const onFocus = vi.fn()
  const onFit = vi.fn()
  const onStep = vi.fn()
  render(<CanvasZoomControls
    labelRef={createRef()} initialZoom={0.9} getZoom={() => 0.5}
    hasSelection={hasSelection} onZoom={onZoom} onFocus={onFocus}
    onFit={onFit} onStep={onStep}
  />)
  return { onZoom, onFocus, onFit, onStep }
}

describe('canvas zoom controls', () => {
  it('syncs 20% overview zoom and reaches 10% from the slider and menu', async () => {
    const { onZoom } = setup()
    const slider = screen.getByRole('slider') as HTMLInputElement
    const trigger = screen.getByRole('button', { name: '缩放与定位' })
    const out = screen.getByRole('button', { name: '缩小' })
    await act(async () => { trigger.textContent = '20%' })
    expect(slider.value).toBe('20')
    expect(out.title).toBe('缩小')
    fireEvent.change(slider, { target: { value: '10' } })
    expect(onZoom).toHaveBeenCalledExactlyOnceWith(0.1)
    expect(out.title).toContain('10%')
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: '10%' }))
    expect(onZoom).toHaveBeenNthCalledWith(2, 0.1)
  })
  it('uses the live zoom and applies a preset once', () => {
    const { onZoom } = setup()
    fireEvent.click(screen.getByRole('button', { name: '缩放与定位' }))
    expect(screen.getByRole('button', { name: '50%' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: '150%' }))
    expect(onZoom).toHaveBeenCalledExactlyOnceWith(1.5)
    expect(screen.queryByRole('group')).toBeNull()
  })
  it('keeps the open menu and slider in sync with viewport zoom changes', async () => {
    const { onZoom } = setup()
    const trigger = screen.getByRole('button', { name: '缩放与定位' })
    fireEvent.click(trigger)
    // ProjectCanvas writes the live zoom directly to the button on viewport changes.
    await act(async () => { trigger.textContent = '150%' })
    expect((screen.getByRole('slider') as HTMLInputElement).value).toBe('150')
    expect(screen.getByRole('button', { name: '50%' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('button', { name: '150%' }).getAttribute('aria-pressed')).toBe('true')
    await act(async () => { trigger.textContent = '143%' })
    expect(screen.queryByRole('button', { pressed: true })).toBeNull()
    expect(onZoom).not.toHaveBeenCalled()
  })
  it('closes when keyboard focus leaves the menu without stealing focus back', () => {
    setup()
    const trigger = screen.getByRole('button', { name: '缩放与定位' })
    trigger.focus()
    fireEvent.click(trigger)
    act(() => screen.getByRole('button', { name: '适应全部' }).focus())
    expect(screen.getByRole('group')).toBeTruthy()
    const next = screen.getByRole('button', { name: '放大' })
    act(() => next.focus())
    expect(screen.queryByRole('group')).toBeNull()
    expect(document.activeElement).toBe(next)
  })
  it('disables focus without a selection', () => {
    const { onFocus } = setup(false)
    fireEvent.click(screen.getByRole('button', { name: '缩放与定位' }))
    const focus = screen.getByRole('button', { name: '定位选中节点' }) as HTMLButtonElement
    expect(focus.disabled).toBe(true)
    fireEvent.click(focus)
    expect(onFocus).not.toHaveBeenCalled()
  })
  it('focuses a selection and fits all nodes', () => {
    const { onFocus, onFit, onStep } = setup()
    fireEvent.click(screen.getByRole('button', { name: '放大' }))
    expect(onStep).toHaveBeenCalledExactlyOnceWith('in')
    fireEvent.click(screen.getByRole('button', { name: '缩放与定位' }))
    fireEvent.click(screen.getByRole('button', { name: '定位选中节点' }))
    expect(onFocus).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '缩放与定位' }))
    fireEvent.click(screen.getByRole('button', { name: '适应全部' }))
    expect(onFit).toHaveBeenCalledOnce()
  })
  it('closes on escape and outside click', () => {
    setup()
    const trigger = screen.getByRole('button', { name: '缩放与定位' })
    fireEvent.click(trigger)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(document.activeElement).toBe(trigger)
    expect(screen.queryByRole('group')).toBeNull()
    fireEvent.click(trigger)
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('group')).toBeNull()
  })
})
