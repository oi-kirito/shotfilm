// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { IconWand } from './Icons'

afterEach(cleanup)

it('uses the shared sparkle icon at compact workbench and canvas sizes', () => {
  const { container, rerender } = render(<IconWand size={13} className="prompt-icon" />)
  const svg = container.querySelector('svg')!
  expect(svg.classList.contains('lucide-sparkles')).toBe(true)
  expect(svg.getAttribute('width')).toBe('13')
  expect(svg.getAttribute('height')).toBe('13')
  expect(svg.getAttribute('stroke-width')).toBe('1.7')
  expect(svg.getAttribute('aria-hidden')).toBe('true')
  expect(svg.classList.contains('prompt-icon')).toBe(true)
  rerender(<IconWand size={14} />)
  expect(container.querySelector('svg')?.getAttribute('width')).toBe('14')
})
