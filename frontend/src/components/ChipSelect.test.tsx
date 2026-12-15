// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import ChipSelect from './ChipSelect'

afterEach(cleanup)

it('keeps a menu closed when its control becomes available again', () => {
  const props = { label: '画幅', value: 'wide', options: [{ value: 'wide', label: '横版' }], onChange: vi.fn() }
  const view = render(<ChipSelect {...props} />)
  const trigger = screen.getByRole('button')
  fireEvent.click(trigger, { detail: 1 })
  expect(screen.getByRole('listbox', { name: '画幅' })).toBeTruthy()
  view.rerender(<ChipSelect {...props} disabled />)
  view.rerender(<ChipSelect {...props} />)
  expect(screen.queryByRole('listbox')).toBeNull()
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
})
