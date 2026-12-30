export const T8_RESOLUTIONS = ['480p', '608p', '672p', '768p']
export const T8_RATIOS = ['16:9', '9:16']

export function isChenyuT8(model?: string | null) {
  return model?.endsWith(':minimax-h3-comfyui-max-10021') === true
}

export function videoResolution(model: string | undefined, settings?: Record<string, unknown>) {
  const resolution = String(settings?.resolution || '720p')
  if (!isChenyuT8(model)) return resolution
  const t8 = String(settings?.chenyu_t8_resolution || resolution).toLowerCase()
  return T8_RESOLUTIONS.includes(t8) ? t8 : '768p'
}
