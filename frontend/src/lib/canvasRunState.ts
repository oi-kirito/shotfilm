export function isCanvasNodeAnimating(status?: string) {
  return status === 'running'
}

export function shouldShowCanvasNodeProgress(
  nodeType: string | undefined,
  status: string | undefined,
  progress: number,
) {
  return !(nodeType === 'output' && status === 'running' && progress <= 0)
}
