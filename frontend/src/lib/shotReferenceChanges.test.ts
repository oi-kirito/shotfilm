import { expect, it } from 'vitest'
import type { CanvasGraphEdge } from './types'
import { shotReferenceChanges } from './shotReferenceChanges'

const shot = (id: string, scene = '候车室', scene_time = '黄昏') => ({ id, label: '镜头 ' + id, scene, scene_time })
const card = (label: string, url: string, asset_kind = 'character') =>
  ({ data: { nodeType: 'project_asset', label, asset_kind, asset_url: url } })
const inputs = new Map([
  ['a', card('林一', '/a.png')], ['a2', card('林一', '/a.png')], ['b', card('林一', '/b.png')],
  ['key', card('林一', '/key.png', 'prop')], ['place', card('候车室', '/old.png', 'scene')],
  ['place2', card('候车室', '/now.png', 'scene')],
])
const ref = (source: string, target: string, role: CanvasGraphEdge['role'] = 'reference') =>
  ({ id: source + '-' + target, source, target, role })

it('remembers the previous look through cutaways and compares by kind, not by node or asset order', () => {
  const changes = shotReferenceChanges(['1', '2', '3', '4'].map(id => shot(id)), inputs, [
    ref('b', '4'), ref('a2', '2'), ref('key', '3'), ref('a', '1'), ref('b', '3', 'first_frame'),
    ref('place', '1'), ref('place2', '3'), ref('a', '4', 'voice_reference'),
  ])
  expect([...changes.keys()]).toEqual(['3', '4'])
  expect(changes.get('3')).toMatchObject([{ kind: 'scene', name: '候车室', previous: '镜头 1', from: 'place', to: 'place2' }])
  expect(changes.get('4')).toMatchObject([{ kind: 'character', name: '林一', previous: '镜头 2', from: 'a2', to: 'b' }])
})

it('resets at a new location or time, and never guesses between multiple looks', () => {
  const links = [ref('a', '1'), ref('b', '2')]
  for (const next of [shot('2', '车厢'), shot('2', '候车室', '夜晚'), shot('2', '')]) {
    expect(shotReferenceChanges([shot('1'), next], inputs, links).size).toBe(0)
  }
  expect(shotReferenceChanges([shot('1'), shot('2')], inputs, [...links, ref('a2', '2')]).size).toBe(0)
  expect(shotReferenceChanges([shot('1'), shot('2')], inputs, [...links, ref('b', '1')]).size).toBe(0)
})

it('tracks voice samples by actor across scene changes, keeping songs and unverified bindings out', () => {
  const samples = new Map(['a', 'b', 'c'].map(id => [id, { data: {
    nodeType: 'project_asset', asset_kind: 'audio', asset_id: id, audio_url: '/' + id + '.wav',
  } }]))
  const line = (source: string, actor: string) => ({ source, actor })
  const shots = [
    { ...shot('1'), voice_inputs: [line('a', '林一')] },
    { ...shot('2'), voice_inputs: [line('b', '苏晚')] },
    shot('3'), { ...shot('4', '车上'), voice_inputs: [line('c', '林一')] },
  ]
  const edges = ['a', 'b', 'b', 'c'].map((source, i) => ({
    ...ref(source, String(i + 1), 'voice_reference'), voice_actor: i === 1 ? '苏晚' : '林一',
  }))
  const changes = shotReferenceChanges(shots, samples, edges)
  expect([...changes.keys()]).toEqual(['4'])
  expect(changes.get('4')).toMatchObject([{
    name: '林一', kind: 'voice', previous: '镜头 1', previousUrl: '/a.wav', currentUrl: '/c.wav', canReuse: true,
  }])
  expect(shotReferenceChanges(shots, samples, [...edges, ref('a', '4', 'voice_reference')]).get('4')?.[0]?.canReuse).toBeFalsy()
  expect(shotReferenceChanges(shots, samples, [...edges.slice(0, -1), ref('c', '4')]).size).toBe(0)
})

it('uses the current generated preview for comparison, but only replaces independent library references', () => {
  const sources = new Map<string, { data: Record<string, unknown> }>(inputs)
  sources.set('live', { data: { nodeType: 'image_generation', production_role: 'character', label: '角色 · 林一', previewUrl: '/c.png' } })
  const rows = [shot('1'), shot('2'), shot('3')]
  const first = [ref('a', '1'), ref('b', '2'), ref('live', '3')]
  const changes = shotReferenceChanges(rows, sources, first)
  expect(changes.get('2')?.[0].canReuse).toBe(true)
  expect(changes.get('3')).toMatchObject([{ canReuse: false, currentUrl: '/c.png' }])
  for (const edge of [ref('3', 'a'), ref('a', '2', 'first_frame')]) {
    expect(shotReferenceChanges(rows, sources, [...first, edge]).get('2')?.[0].canReuse).toBe(false)
  }
  for (const data of [{ workspace_id: 'w' }, { prompt_reference_layout: [{ assetId: 'b', offset: 8 }] }]) {
    sources.set('2', { data })
    expect(shotReferenceChanges(rows, sources, first).get('2')?.[0].canReuse).toBe(false)
  }
})
