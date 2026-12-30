// @vitest-environment jsdom
import type { Edge } from '@xyflow/react'
import { describe, expect, it } from 'vitest'
import { videoResolution } from '../lib/chenyuT8'
import type {
  Asset,
  CanvasAgentAction,
  CanvasAgentWorkflowShot,
  CanvasGraphNodeType,
  ProjectAsset,
} from '../lib/types'
import {
  WORKFLOW_NODE_GAP,
  buildWorkflowNodes,
  canvasReferenceLinks,
  closestCanvasAspectRatio,
  comfyWorkflowLabel,
  promptPolishContext,
  dedupeMentionAssetNodes,
  generationTargetNodes,
  insertPromptReferencePlacement,
  mergeProjectAssetNodes,
  normalizeLegacyPromptReferences,
  nodeMenuTypesForConnection,
  referenceAssetNumber,
  removePromptMention,
  removeWorkflowStarterOutputEdge,
  replaceVideoNodeWithShots,
  splitVideoEdges,
  resolveAgentGenerationTarget,
  resolveGenerationTargetId,
  v2vSourceValidationError,
  workflowConnections,
  workflowShotParams,
  workflowVideoPrompt,
  workflowStartPosition,
  type FlowNode,
} from './ProjectCanvas'

describe('model-aware prompt optimization', () => {
  it('keeps the canvas resolution per model when switching back from T8', () => {
    const model = 'chenyu-t8:minimax-h3-comfyui-max-10021'
    const settings = { resolution: '1080p', chenyu_t8_resolution: '672p' }
    expect(videoResolution(model, { resolution: '720p' })).toBe('768p')
    expect(videoResolution(model, settings)).toBe('672p')
    expect(videoResolution('agnes:agnes-video-2.5-flash', settings)).toBe('1080p')
  })

  it('targets H3 reference mode even when T8 only has an opening picture', () => {
    const model = 'chenyu-t8:minimax-h3-comfyui-max-10021'
    const video = flowNode('video', 'video_generation', 500, {
      execution_engine: 'shotfilm', model_str: model, params: { duration: 15 },
    })
    const image = flowNode('image', 'project_asset', 0)
    expect(promptPolishContext(video, [image, video], [])).toMatchObject({ input_mode: 't2va' })
    expect(promptPolishContext(video, [image, video], [
      { id: 'opening', source: image.id, target: video.id, data: { role: 'first_frame' } },
    ])).toMatchObject({ input_mode: 'ref2va', target_model: model, workflow_id: null, duration: 15 })
  })

  it('keeps the text model separate from the target media model', () => {
    const text = flowNode('text', 'prompt', 0, { model_str: 'codex-local:codex-text' })
    const video = flowNode('video', 'video_generation', 500, { model_str: 'video:h3' })
    expect(promptPolishContext(text, [text], [])).toMatchObject({ model_str: 'codex-local:codex-text', target_model: null })
    expect(promptPolishContext(text, [text, video], [{ id: 'a', source: 'text', target: 'video' }]))
      .toMatchObject({ model_str: 'codex-local:codex-text', target_model: 'video:h3' })
  })

  it('uses the connected generation workflow and duration', () => {
    const prompt = flowNode('prompt', 'prompt', 0)
    const video = flowNode('video', 'video_generation', 500, {
      execution_engine: 'comfyui', workflow_id: 'h3-workflow', params: { duration: 5 },
    })
    expect(promptPolishContext(prompt, [prompt, video], [
      { id: 'edge', source: 'prompt', target: 'video' },
    ])).toEqual({ scene: 'video', workflow_id: 'h3-workflow', duration: 5, target_model: null, input_mode: 't2va' })
  })
  it('does not pick an arbitrary model when a prompt feeds multiple generators', () => {
    const prompt = flowNode('prompt', 'prompt', 0)
    const a = flowNode('a', 'image_generation', 500, { model_str: 'qwen' })
    const b = flowNode('b', 'image_generation', 800, { model_str: 'other' })
    expect(promptPolishContext(prompt, [prompt, a, b], [
      { id: 'a', source: 'prompt', target: 'a' },
      { id: 'b', source: 'prompt', target: 'b' },
    ]).target_model).toBeNull()
  })
  it('distinguishes identity references from first and last frames', () => {
    const video = flowNode('video', 'video_generation', 500)
    const image = flowNode('image', 'project_asset', 0)
    const edge = { id: 'ref', source: image.id, target: video.id, data: { role: 'reference' } }
    expect(promptPolishContext(video, [image, video], [edge]).input_mode).toBe('ref2va')
    expect(promptPolishContext(video, [image, video], [
      { ...edge, data: { role: 'first_frame' } },
      { ...edge, id: 'last', data: { role: 'tail_frame' } },
    ]).input_mode).toBe('fl2va')
  })
  it('uses a previous video as the opening image, independently of a supplied ending', () => {
    const video = flowNode('video', 'video_generation', 800)
    const prev = flowNode('prev', 'video_generation', 0)
    const end = flowNode('end', 'project_asset', 200)
    const nodes = [video, prev, end]
    const link = { id: 'prev-frame', source: prev.id, target: video.id, data: { role: 'tail_frame' } }
    expect(promptPolishContext(video, nodes, [link]).input_mode).toBe('i2va')
    expect(promptPolishContext(video, nodes, [link, { ...link, id: 'end-frame', source: end.id }]).input_mode).toBe('fl2va')
    video.data.params = { scene_change: true }
    expect(promptPolishContext(video, nodes, [link]).input_mode).toBe('t2va')
  })

  it.each([
    [{ scene: '堂屋' }, { scene: '车厢' }, 't2va'],
    [{ scene_name: '车厢', scene_time: '日' }, { scene: '车厢', scene_time: '夜' }, 't2va'],
    [{ scene: ' @车厢' }, { scene_name: '车厢' }, 'i2va'],
    [{ scene_key: 'house' }, { scene_key: 'house', transition_type: 'time_jump' }, 't2va'],
    [{ characters: ['甲'] }, { characters: ['乙'], continuity_reference: true }, 't2va'],
    [{ characters: ['甲', '@乙'] }, { characters: ['乙'] }, 't2va'],
    [{ characters: ['乙'] }, { characters: ['甲', '@乙'] }, 'i2va'],
    [{ characters: ['甲', '@乙'] }, { characters: ['乙'], continuity_reference: true }, 'ref2va'],
  ] as const)('uses only a compatible previous frame for %j → %j', (from, to, mode) => {
    const prev = flowNode('previous', 'video_generation', 0, { params: from, outputUrl: '/static/old.mp4' })
    const video = flowNode('video', 'video_generation', 500, { params: to })
    const nodes = [prev, video]
    const edges = [{ id: 'e', source: prev.id, target: video.id, data: { role: 'tail_frame' } }]
    expect(promptPolishContext(video, nodes, edges).input_mode).toBe(mode)
    if (mode === 't2va') expect(canvasReferenceLinks(nodes, edges, []).referenceAssetsByNode.get('video')).toEqual([])
  })

  it('stops showing a previous video as an input on scene change or disconnection', () => {
    const prev = flowNode('prev', 'video_generation', 0, { outputUrl: '/static/room.mp4', params: { scene_key: 'room' } })
    const video = flowNode('video', 'video_generation', 500, { params: { scene_key: 'room' } })
    const nodes = [video, prev]
    const edge = { id: 'e', source: 'prev', target: 'video' }
    expect(promptPolishContext(video, nodes, [edge]).input_mode).toBe('i2va')
    video.data.params = { scene_key: 'train', continuity_reference: true }
    const inputs = [{ ...edge, data: { role: 'tail_frame' } }]
    expect(promptPolishContext(video, nodes, inputs).input_mode).toBe('t2va')
    expect(canvasReferenceLinks(nodes, inputs, []).referenceAssetsByNode.get('video')).toEqual([])
    expect(promptPolishContext(video, nodes, []).input_mode).toBe('t2va')
    video.data.params.scene_key = 'room'
    expect(promptPolishContext(video, nodes, inputs).input_mode).toBe('ref2va')
    expect(canvasReferenceLinks(nodes, inputs, []).referenceAssetsByNode.get('video')).toHaveLength(1)
  })
})

describe('node creation menu connections', () => {
  it('labels character swap distinctly from motion transfer', () => {
    expect(comfyWorkflowLabel({ id: 'swap', name: 'Simple', output_type: 'video',
      operation: 'character_swap', field_map: { source_video: { path: '5.inputs.video' } },
    })).toBe('OpenJutsu · 角色替换')
  })
  it('requires one character reference for an OpenJutsu target', () => {
    const swap = flowNode('swap', 'video_generation', 500, { execution_engine: 'comfyui', workflow_id: 'openjutsu' })
    const source = flowNode('source', 'project_asset', 0, { asset_kind: 'video' })
    const picture = flowNode('picture', 'project_asset', 0, { asset_kind: 'image' })
    const workflows = [{ id: 'openjutsu', name: 'Single', output_type: 'video', operation: 'character_swap' as const,
      field_map: { source_video: { path: '5.inputs.video' } } }]
    const sourceEdge = { id: 'source-edge', source: source.id, target: swap.id, data: { role: 'source_video' } }
    const pictureEdge = { id: 'picture-edge', source: picture.id, target: swap.id, data: { role: 'reference' } }
    expect(v2vSourceValidationError([swap, source, picture], [sourceEdge], swap.id, workflows)).toContain('恰好一张')
    expect(v2vSourceValidationError([swap, source, picture], [sourceEdge, pictureEdge], swap.id, workflows)).toBeNull()
    expect(v2vSourceValidationError([swap, source, picture], [sourceEdge, pictureEdge, { ...pictureEdge, id: 'extra' }], swap.id, workflows)).toContain('恰好一张')
  })
  it('keeps the existing node types for an unconnected menu', () => {
    expect(nodeMenuTypesForConnection()).toEqual([
      'prompt', 'project_asset', 'image_generation', 'video_generation',
      'audio_generation', 'output',
    ])
  })

  it('only offers video generation downstream of audio', () => {
    expect(nodeMenuTypesForConnection('audio_generation', 'output')).toEqual(['video_generation'])
  })

  it('only offers media producers upstream of an output', () => {
    expect(nodeMenuTypesForConnection('output', 'input')).toEqual([
      'image_generation', 'video_generation',
    ])
  })

  it('offers prompts and assets upstream but not downstream of an image', () => {
    expect(nodeMenuTypesForConnection('image_generation', 'input')).toEqual([
      'prompt', 'project_asset', 'image_generation', 'video_generation',
    ])
    expect(nodeMenuTypesForConnection('image_generation', 'output')).toEqual([
      'image_generation', 'video_generation', 'output',
    ])
  })

  it('does not offer connections into source-only nodes or out of sinks', () => {
    expect(nodeMenuTypesForConnection('prompt', 'input')).toEqual([])
    expect(nodeMenuTypesForConnection('output', 'output')).toEqual([])
  })
})

const shots = Array.from({ length: 6 }, (_, index) => ({
  label: `第 ${index + 1} 段`,
  duration: 10,
  lyrics: `第 ${index + 1} 段歌词`,
  video_prompt: `第 ${index + 1} 段视频提示词`,
}))

const action = {
  type: 'create_workflow',
  name: '一分钟歌曲',
  image_prompt: '雨夜舞台，歌手站在聚光灯下',
  video_prompt: '镜头缓慢推进',
  lyrics: '整首歌词',
  music_style: '原创中文流行',
  shots,
  params: {
    ratio: '9:16',
    size: '2K',
    duration: 10,
    resolution: '720p',
    generate_audio: true,
  },
} satisfies CanvasAgentAction

const DIRECTOR_BLOCK =
  '延续上游画面中的歌手、服装与舞台环境，动作自然连贯；镜头从全景缓慢推进到中近景，聚光灯随节拍扫过，真实运动，无突变，无文字。'

const refAsset = (id: string, referenceNodeKey: string): Asset => ({
  id,
  type: 'image',
  url: `/static/${id}.png`,
  cdn_url: null,
  thumbnail_url: null,
  width: 1024,
  height: 1024,
  duration_sec: null,
  file_size_bytes: null,
  mime_type: 'image/png',
  source_model: null,
  source_model_label: null,
  source_prompt: null,
  source_params: { reference_node_key: referenceNodeKey },
  title: id,
  is_favorited: false,
  task_id: null,
  conversation_id: null,
  project_id: 'project',
  created_at: null,
})

const videoRefAsset = (id: string, referenceNodeKey: string): Asset => ({
  ...refAsset(id, referenceNodeKey),
  type: 'video',
  url: `/static/${id}.mp4`,
  mime_type: 'video/mp4',
})

const v2vWorkflow = {
  id: 'v2v-workflow',
  name: 'H3 Motion',
  output_type: 'video',
  field_map: {
    source_video: { path: '10.inputs.video' },
  },
} satisfies Parameters<typeof comfyWorkflowLabel>[0]

const projectAsset = (
  id: string,
  name: string,
  imageUrl: string,
): ProjectAsset => ({
  id,
  project_id: 'project',
  kind: 'character',
  name,
  description: null,
  status: 'succeeded',
  image_url: imageUrl,
  ref_urls: [],
  asset_id: `${id}-global`,
  episode_indexes: [],
  prompt: null,
  sort_order: 0,
  audio_text: null,
  voice_key: null,
  voice_source: null,
  audio_status: 'idle',
  audio_url: null,
  audio_seconds: null,
  audio_asset_id: null,
  created_at: null,
})

function backendShot(
  index: number,
  total: number,
  duration: number,
  lyrics: string,
): CanvasAgentWorkflowShot {
  return {
    label: `第 ${index} 段`,
    duration,
    lyrics,
    video_prompt: `第 ${index}/${total} 段，时长 ${duration} 秒。${DIRECTOR_BLOCK} 本段演唱歌词：${lyrics}`,
  }
}

const backendShots = Array.from({ length: 6 }, (_, index) =>
  backendShot(index + 1, 6, 10, `第 ${index + 1} 段歌词\n第二行歌词`),
)

const backendAction = {
  type: 'create_workflow',
  name: '一分钟歌曲',
  image_prompt: '雨夜舞台，歌手站在聚光灯下',
  video_prompt: DIRECTOR_BLOCK,
  lyrics: backendShots.map((shot) => shot.lyrics).join('\n'),
  music_style:
    '原创中文流行主题曲，情绪逐段推进，清晰人声，旋律易记，配器与画面氛围同步。',
  shots: backendShots,
  params: {
    ratio: '9:16',
    size: '2K',
    duration: 10,
    resolution: '720p',
    generate_audio: true,
  },
} satisfies CanvasAgentAction

function flowNode(
  id: string,
  nodeType: CanvasGraphNodeType,
  x: number,
  data: Partial<FlowNode['data']> = {},
): FlowNode {
  return {
    id,
    type: 'canvasNode',
    position: { x, y: 120 },
    data: { nodeType, ...data },
  }
}

function appendWorkflowConnections(nodes: FlowNode[], sourceEdges: Edge[]) {
  const edges = [...sourceEdges]
  for (const connection of workflowConnections(nodes)) {
    const source = connection.source
    const target = connection.target
    if (edges.some((edge) => edge.source === source && edge.target === target)) {
      continue
    }
    const pending = [target]
    const visited = new Set<string>()
    let createsCycle = false
    while (pending.length) {
      const current = pending.pop()
      if (!current) continue
      if (current === source) {
        createsCycle = true
        break
      }
      if (visited.has(current)) continue
      visited.add(current)
      edges
        .filter((edge) => edge.source === current)
        .forEach((edge) => pending.push(edge.target))
    }
    if (createsCycle) continue
    edges.push({
      id: `sequence-${edges.length}`,
      source,
      target,
      data: connection.role ? { role: connection.role } : undefined,
    })
  }
  return edges
}

function edgePair(edge: Pick<Edge, 'source' | 'target'>) {
  return `${edge.source}->${edge.target}`
}

function hasCycle(nodeIds: string[], edges: Edge[]) {
  const state = new Map<string, 'visiting' | 'visited'>()
  const outgoing = new Map<string, string[]>()
  for (const edge of edges) {
    outgoing.set(edge.source, [
      ...(outgoing.get(edge.source) || []),
      edge.target,
    ])
  }
  const visit = (nodeId: string): boolean => {
    const current = state.get(nodeId)
    if (current === 'visiting') return true
    if (current === 'visited') return false
    state.set(nodeId, 'visiting')
    if ((outgoing.get(nodeId) || []).some(visit)) return true
    state.set(nodeId, 'visited')
    return false
  }
  return nodeIds.some(visit)
}

describe('CanvasAgent create_workflow', () => {
  it('labels an H3 V2V workflow and keeps source video out of references', () => {
    const sourceVideo = videoRefAsset('source-video', 'video-source')
    const referenceImage = refAsset('reference-image', 'image-reference')
    const links = canvasReferenceLinks(
      [
        flowNode('source-node', 'project_asset', 0, {
          asset_id: sourceVideo.id,
          asset_kind: 'video',
        }),
        flowNode('reference-node', 'project_asset', 180, {
          asset_id: referenceImage.id,
          asset_kind: 'image',
        }),
        flowNode('v2v', 'video_generation', 420, {
          execution_engine: 'comfyui',
          workflow_id: v2vWorkflow.id,
        }),
      ],
      [
        {
          id: 'source-edge',
          source: 'source-node',
          target: 'v2v',
          data: { role: 'source_video' },
        },
        {
          id: 'reference-edge',
          source: 'reference-node',
          target: 'v2v',
          data: { role: 'reference' },
        },
      ],
      [sourceVideo, referenceImage],
    )

    expect(comfyWorkflowLabel(v2vWorkflow)).toBe('动作迁移 · 跟着源视频的动作出片')
    expect(links.sourceVideoAssetsByNode.get('v2v')).toEqual(sourceVideo)
    expect(links.sourceVideoEdgesByNode.get('v2v')).toBe('source-edge')
    expect(links.referenceAssetsByNode.get('v2v')).toEqual([referenceImage])
  })

  it('requires exactly one source video before running H3 V2V', () => {
    const target = flowNode('v2v', 'video_generation', 420, {
      execution_engine: 'comfyui',
      workflow_id: v2vWorkflow.id,
    })
    const sourceA = flowNode('source-a', 'project_asset', 0, {
      asset_kind: 'video',
    })
    const sourceB = flowNode('source-b', 'project_asset', 180, {
      asset_kind: 'video',
    })

    expect(
      v2vSourceValidationError([target], [], target.id, [v2vWorkflow]),
    ).toContain('请先连接一个源视频')
    expect(
      v2vSourceValidationError(
        [sourceA, sourceB, target],
        [
          {
            id: 'source-a-edge',
            source: sourceA.id,
            target: target.id,
            data: { role: 'source_video' },
          },
          {
            id: 'source-b-edge',
            source: sourceB.id,
            target: target.id,
            data: { role: 'source_video' },
          },
        ],
        target.id,
        [v2vWorkflow],
      ),
    ).toContain('只能连接一个源视频')
    expect(
      v2vSourceValidationError(
        [sourceA, target],
        [
          {
            id: 'source-a-edge',
            source: sourceA.id,
            target: target.id,
            data: { role: 'source_video' },
          },
        ],
        target.id,
        [v2vWorkflow],
      ),
    ).toBeNull()
  })

  it('keeps text after the caret when replacing an inline mention', () => {
    expect(removePromptMention('前面@后面文字', 2, 3)).toBe('前面后面文字')
    expect(removePromptMention('前面@江后面文字', 2, 4)).toBe('前面后面文字')
  })

  it('keeps existing inline references aligned when inserting another mention', () => {
    const result = insertPromptReferencePlacement(
      [
        { assetId: 'before', offset: 2 },
        { assetId: 'same-position', offset: 4 },
        { assetId: 'after-query', offset: 10 },
      ],
      'new-asset',
      4,
      8,
    )

    expect(result.insertedIndex).toBe(2)
    expect(result.placements).toEqual([
      { assetId: 'before', offset: 2 },
      { assetId: 'same-position', offset: 4 },
      { assetId: 'new-asset', offset: 4 },
      { assetId: 'after-query', offset: 6 },
    ])
  })

  it('keeps repeated inline mentions on the tray reference number', () => {
    const assets = [
      refAsset('asset-role', 'image-role'),
      refAsset('asset-stage', 'image-stage'),
    ]

    expect(referenceAssetNumber(assets, 'asset-role', 4)).toBe(1)
    expect(referenceAssetNumber(assets, 'asset-stage', 6)).toBe(2)
  })

  it('infers the displayed video ratio from its rendered dimensions', () => {
    expect(closestCanvasAspectRatio(720, 1280)).toBe('9:16')
    expect(closestCanvasAspectRatio(720, 1260)).toBe('9:16')
    expect(closestCanvasAspectRatio(1920, 1080)).toBe('16:9')
    expect(closestCanvasAspectRatio(1024, 1024)).toBe('1:1')
    expect(closestCanvasAspectRatio(null, 1280)).toBeNull()
  })

  it('keeps each video’s reference order when its incoming edges are interleaved', () => {
    const role = refAsset('role', 'a')
    const scene = refAsset('scene', 'b')
    const links = canvasReferenceLinks(
      [
        flowNode('a', 'project_asset', 0, { asset_id: role.id }),
        flowNode('b', 'project_asset', 180, { asset_id: scene.id }),
        flowNode('first', 'video_generation', 360),
        flowNode('second', 'video_generation', 540),
      ],
      [
        { id: '1', source: 'b', target: 'first' },
        { id: '2', source: 'a', target: 'second' },
        { id: '3', source: 'a', target: 'first' },
        { id: '4', source: 'b', target: 'second' },
      ],
      [role, scene],
    )
    expect(links.referenceAssetsByNode.get('first')).toEqual([scene, role])
    expect(links.referenceAssetsByNode.get('second')).toEqual([role, scene])
  })

  it('preserves picture numbers when a thumbnail is only available from the canvas', () => {
    const scene = refAsset('scene', 'b')
    const links = canvasReferenceLinks([
      flowNode('a', 'project_asset', 0, { asset_id: 'actor', asset_url: '/static/actor.png' }),
      flowNode('b', 'project_asset', 180, { asset_id: scene.id }),
      flowNode('video', 'video_generation', 360),
    ], [
      { id: '1', source: 'a', target: 'video' },
      { id: '2', source: 'b', target: 'video' },
    ], [scene])
    expect(links.referenceAssetsByNode.get('video')?.map(asset => asset.id)).toEqual(['actor', 'scene'])
  })

  it('keeps inline layout assets that have no media-node edge', () => {
    const inline = {
      ...refAsset('asset-inline', 'missing-node'),
      source_params: {},
    }
    const links = canvasReferenceLinks(
      [
        flowNode('video', 'video_generation', 0, {
          prompt: '镜头参考',
          prompt_reference_layout_version: 2,
          prompt_reference_layout: [
            { assetId: inline.id, offset: 0 },
            { assetId: inline.id, offset: 2 },
          ],
        }),
      ],
      [],
      [inline],
    )

    expect(links.referenceAssetsByNode.get('video')).toEqual([inline])
  })

  it('dedupes linked and inline copies of the same image by media URL', () => {
    const linked = refAsset('asset-linked', 'asset:project-1')
    const inline = {
      ...refAsset('asset-inline', 'missing-node'),
      title: '林默（定妆）',
      source_params: {},
      url: linked.url,
    }
    const links = canvasReferenceLinks(
      [
        flowNode('asset:project-1', 'project_asset', 0, {
          label: '林默',
          asset_url: linked.url || undefined,
          project_asset_id: 'project-1',
        }),
        flowNode('video', 'video_generation', 300, {
          prompt: '林默站在厨房里',
          prompt_reference_layout_version: 2,
          prompt_reference_layout: [{ assetId: inline.id, offset: 0 }],
        }),
      ],
      [{ id: 'edge-1', source: 'asset:project-1', target: 'video' }],
      [linked, inline],
    )

    const references = links.referenceAssetsByNode.get('video') || []
    expect(references).toHaveLength(1)
    expect(references[0].url).toBe(linked.url)
  })

  it('keeps a canvas project asset when its global asset is outside the loaded pool', () => {
    const links = canvasReferenceLinks(
      [
        flowNode('asset:project-role', 'project_asset', 0, {
          label: '林默',
          asset_id: 'generated-role',
          asset_url: '/static/role.png',
          project_asset_id: 'project-role',
        }),
        flowNode('video', 'video_generation', 300, {
          prompt: '林默站在厨房里',
          prompt_reference_layout_version: 2,
          prompt_reference_layout: [
            { assetId: 'generated-role', offset: 0 },
          ],
        }),
      ],
      [{ id: 'edge-1', source: 'asset:project-role', target: 'video' }],
      [],
    )

    expect(links.referenceAssetsByNode.get('video')).toMatchObject([
      { id: 'generated-role', url: '/static/role.png' },
    ])
  })

  it('turns legacy mixed placeholders into inline reference images', () => {
    const normalized = normalizeLegacyPromptReferences(
      {
        ...flowNode('video', 'video_generation', 0).data,
        prompt: '【素材】 {{Mixed 1}} 角色图，{{Mixed 2}} 舞台图。',
        reference_settings: {
          params: {
            mixedListOrder: ['image-role', 'image-stage'],
          },
        },
      },
      [
        refAsset('asset-role', 'image-role'),
        refAsset('asset-stage', 'image-stage'),
      ],
    )

    expect(normalized).toEqual({
      prompt: '【素材】  角色图， 舞台图。',
      layout: [
        { assetId: 'asset-role', offset: 5 },
        { assetId: 'asset-stage', offset: 10 },
      ],
    })
  })

  it('maps legacy reference order through incoming canvas nodes', () => {
    const normalized = normalizeLegacyPromptReferences(
      {
        ...flowNode('video', 'video_generation', 0).data,
        prompt: '{{Mixed 1}} 角色图，{{Mixed 2}} 舞台图。',
        reference_settings: {
          params: {
            mixedListOrder: ['image-role', 'image-stage'],
          },
        },
      },
      [
        { ...refAsset('asset-role', 'image-role'), source_params: {} },
        { ...refAsset('asset-stage', 'image-stage'), source_params: {} },
      ],
      new Map([
        ['image-role', 'asset-role'],
        ['image-stage', 'asset-stage'],
      ]),
    )

    expect(normalized).toEqual({
      prompt: '角色图， 舞台图。',
      layout: [
        { assetId: 'asset-role', offset: 0 },
        { assetId: 'asset-stage', offset: 4 },
      ],
    })
  })

  it('keeps legacy reference offsets aligned when trimming leading whitespace', () => {
    const normalized = normalizeLegacyPromptReferences(
      {
        ...flowNode('video', 'video_generation', 0).data,
        prompt: '  {{Mixed 1}}角色图，{{Mixed 2}} 舞台图。',
        reference_settings: {
          params: {
            mixedListOrder: ['image-role', 'image-stage'],
          },
        },
      },
      [
        refAsset('asset-role', 'image-role'),
        refAsset('asset-stage', 'image-stage'),
      ],
    )

    expect(normalized).toEqual({
      prompt: '角色图， 舞台图。',
      layout: [
        { assetId: 'asset-role', offset: 0 },
        { assetId: 'asset-stage', offset: 4 },
      ],
    })
  })

  it('turns workbench asset tokens into inline reference images', () => {
    const role: ProjectAsset = {
      id: 'c7b216aa-2e95-46cb-b703-1bb940924093',
      project_id: 'project',
      kind: 'character',
      name: '林默',
      description: null,
      status: 'succeeded',
      image_url: '/static/role.png',
      ref_urls: [],
      asset_id: 'generated-role',
      episode_indexes: [],
      prompt: null,
      sort_order: 0,
      audio_text: null,
      voice_key: null,
      voice_source: null,
      audio_status: 'idle',
      audio_url: null,
      audio_seconds: null,
      audio_asset_id: null,
      created_at: null,
    }
    const scene: ProjectAsset = {
      ...role,
      id: 'adc0daa-f198-4a37-ac39-47102e680e61',
      kind: 'scene',
      name: '老旧公寓厨房',
      asset_id: 'generated-scene',
      sort_order: 1,
    }
    const roleImage = refAsset(role.asset_id!, '角色')
    const sceneImage = refAsset(scene.asset_id!, '场景')
    const normalized = normalizeLegacyPromptReferences(
      {
        ...flowNode('video', 'video_generation', 0).data,
        prompt:
          `由林默[creative-asset:${role.id}]登场，老旧公寓厨房[creative-asset:${scene.id}]熄灯。`,
      },
      [roleImage, sceneImage],
      new Map(),
      [roleImage, sceneImage],
      [role, scene],
    )

    expect(normalized).toEqual({
      prompt: '由登场，熄灯。',
      layout: [
        { assetId: roleImage.id, offset: 1 },
        { assetId: sceneImage.id, offset: 4 },
      ],
    })
    expect(normalized?.prompt).not.toContain('creative-asset')
    expect(normalized?.prompt).not.toContain(role.id)
    expect(normalized?.prompt).not.toContain(scene.id)
  })

  it('binds workbench tokens to the reference asset connected by the canvas', () => {
    const role: ProjectAsset = {
      id: 'c7b216aa-2e95-46cb-b703-1bb940924093',
      project_id: 'project',
      kind: 'character',
      name: '林默',
      description: null,
      status: 'succeeded',
      image_url: '/static/role.png',
      ref_urls: [],
      asset_id: 'generated-role',
      episode_indexes: [],
      prompt: null,
      sort_order: 0,
      audio_text: null,
      voice_key: null,
      voice_source: null,
      audio_status: 'idle',
      audio_url: null,
      audio_seconds: null,
      audio_asset_id: null,
      created_at: null,
    }
    const connectedReference = {
      ...refAsset('canvas:asset:workbench-role', '角色'),
      url: role.image_url,
      title: role.name,
    }
    const normalized = normalizeLegacyPromptReferences(
      {
        ...flowNode('video', 'video_generation', 0).data,
        prompt: `林默[creative-asset:${role.id}]登场。`,
      },
      [connectedReference],
      new Map(),
      [],
      [role],
    )

    expect(normalized).toEqual({
      prompt: '登场。',
      layout: [{ assetId: connectedReference.id, offset: 0 }],
    })
  })

  it('keeps the project asset preview and global id when refreshing its node', () => {
    const role = projectAsset('project-role', '顾辰', '/static/guchen.png')
    const merged = mergeProjectAssetNodes(
      [
        flowNode('asset-project-role', 'project_asset', 0, {
          project_asset_id: role.id,
          label: '顾辰',
        }),
      ],
      [role],
    )

    expect(merged).toHaveLength(1)
    expect(merged[0].id).toBe('asset-project-role')
    expect(merged[0].data.asset_id).toBe(role.asset_id)
    expect(merged[0].data.asset_url).toBe(role.image_url)
    expect(merged[0].data.previewUrl).toBe(role.image_url)
  })

  it('drops the old picture and global id when a project look is replaced or cleared', () => {
    const role = projectAsset('role', '顾辰', '/static/old.png')
    const previous = flowNode('asset:role', 'project_asset', 0, {
      project_asset_id: role.id, label: role.name, asset_id: 'old',
      asset_url: '/static/old.png', previewUrl: '/static/old.png',
    })
    const [uploaded] = mergeProjectAssetNodes([previous], [{ ...role, asset_id: null, image_url: '/static/new.png' }])
    expect(uploaded.data.asset_id).toBeUndefined()
    expect(uploaded.data.previewUrl).toBe('/static/new.png')
    const [cleared] = mergeProjectAssetNodes([previous], [{ ...role, asset_id: null, image_url: null, status: 'pending' }])
    expect(cleared.data.asset_id).toBeUndefined()
    expect(cleared.data.previewUrl).toBeUndefined()
    expect(cleared.data.asset_url).toBeUndefined()
    expect(cleared.data.project_asset_id).toBe(role.id)
  })

  it('redirects a legacy asset node to the matching project asset node', () => {
    const role = projectAsset('project-role', '顾辰', '/static/guchen.png')
    const legacy = flowNode('asset-legacy-role', 'project_asset', 0, {
      asset_id: role.asset_id || undefined,
      asset_url: role.image_url || undefined,
    })
    const projectNode = flowNode('asset:project-role', 'project_asset', 320, {
      asset_id: role.asset_id || undefined,
      project_asset_id: role.id,
      asset_url: role.image_url || undefined,
      previewUrl: role.image_url || undefined,
    })

    const result = dedupeMentionAssetNodes(
      [legacy, projectNode],
      [
        { id: 'legacy-edge', source: legacy.id, target: 'video' },
        { id: 'project-edge', source: projectNode.id, target: 'video' },
      ],
    )

    expect(result.nodes.map((node) => node.id)).toEqual([projectNode.id])
    expect(result.edges).toHaveLength(1)
    expect(result.edges[0].source).toBe(projectNode.id)
    expect(result.edges[0].target).toBe('video')
  })

  it('keeps unresolved workbench asset tokens as prompt text', () => {
    const role = {
      ...refAsset('c7b216aa-2e95-46cb-b703-1bb940924093', '角色'),
      title: '林默',
    }
    const missingId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const normalized = normalizeLegacyPromptReferences(
      {
        ...flowNode('video', 'video_generation', 0).data,
        prompt: `林默[creative-asset:${role.id}]登场，无名[creative-asset:${missingId}]站在门边。`,
      },
      [role],
      new Map(),
      [role],
    )

    expect(normalized).toEqual({
      prompt: `登场，无名[creative-asset:${missingId}]站在门边。`,
      layout: [{ assetId: role.id, offset: 0 }],
    })
  })

  it('replaces a selected video node with a 6 + 6 second shot chain', () => {
    const target = flowNode('video-old', 'video_generation', 760, {
      label: '旧视频',
      prompt: '少年在雪中拔剑',
      params: { duration: 12, generate_audio: false },
      selected: true,
    })
    const replacement = {
      type: 'replace_video_node',
      node_id: 'video-old',
      name: '雪中拔剑',
      shots: [
        {
          label: '第 1 段',
          duration: 6,
          lyrics: '',
          video_prompt: '第 1/2 段，时长 6 秒，少年拔剑起势',
        },
        {
          label: '第 2 段',
          duration: 6,
          lyrics: '',
          video_prompt: '第 2/2 段，时长 6 秒，少年挥剑向前',
        },
      ],
      params: {
        ratio: '9:16',
        size: '4K',
        resolution: '1080p',
        duration: 6,
      },
    } satisfies CanvasAgentAction

    const nodes = replaceVideoNodeWithShots(replacement, target, 'split')

    expect(nodes.map((node) => node.id)).toEqual([
      'video-old',
      'video-2-split',
    ])
    expect(nodes.map((node) => node.data.params?.duration)).toEqual([6, 6])
    expect(nodes.every((node) => node.data.nodeType === 'video_generation')).toBe(
      true,
    )
    expect(nodes[0].data.params).toMatchObject({
      ratio: '9:16',
      size: '4K',
      resolution: '1080p',
    })
    expect(nodes[1].position.x - nodes[0].position.x).toBe(WORKFLOW_NODE_GAP)
  })

  it('keeps the workflow across split shots but never carries a stale line or old actor', () => {
    const model = { execution_engine: 'comfyui' as const, workflow_id: 'h3', connection_pool: 'lan' as const }
    const target = flowNode('old', 'video_generation', 300, {
      ...model, asset_id: 'old-result',
      params: { ratio: '16:9', duration: 10, generate_audio: true, audio_mode: 'dialogue',
        scene_key: 'house', characters: ['老者'], dialogue: '坐下。', speaker: '老者', continuity_reference: true },
    })
    const nodes = replaceVideoNodeWithShots({
      type: 'replace_video_node', node_id: 'old', name: '进站', params: { resolution: '1080p' },
      shots: [
        { label: '空镜', duration: 5, lyrics: '', video_prompt: '列车驶过站台。', scene: '站台', audio_mode: 'silent' },
        { label: '旅客', duration: 5, lyrics: '', video_prompt: '他四处张望。', characters: ['林一'], speaker: '林一',
          dialogue: '来晚了。', audio_mode: 'voiceover', scene: '车厢', scene_change: true },
      ],
    }, target, 'split')
    for (const { data } of nodes) {
      expect(data).toMatchObject({ ...model, params: { ratio: '16:9', resolution: '1080p', generate_audio: true } })
      expect(data.asset_id).toBeUndefined()
      expect(data.params?.scene_key).toBeUndefined()
      expect(data.params?.continuity_reference).toBeUndefined()
    }
    expect(nodes[0].data.params?.speaker).toBeUndefined()
    expect(nodes[0].data.params?.dialogue).toBeUndefined()
    expect(nodes[0].data.params?.characters).toBeUndefined()
    expect(nodes[1].data.params?.speaker).toBe('林一')
    expect(nodes[1].data.prompt).not.toContain('唯一主说话人')
  })

  it('keeps the opening and ending at the real boundaries and shares only applicable images within a scene', () => {
    const parts = [
      flowNode('v', 'video_generation', 0, { params: { scene: '车厢', characters: ['林一', '苏晚'] } }),
      flowNode('b', 'video_generation', 320, { params: { scene: '车厢', characters: ['苏晚'] } }),
      flowNode('c', 'video_generation', 640, { params: { scene: '站外', characters: ['苏晚'] } }),
    ]
    const inputs = [
      flowNode('first', 'image_generation', 0), flowNode('end', 'image_generation', 0),
      flowNode('prev', 'video_generation', 0), flowNode('audio', 'audio_generation', 0),
      flowNode('lin', 'project_asset', 0, { asset_kind: 'character', label: '林一' }),
      flowNode('su', 'image_generation', 0, { production_role: 'character', label: '角色 · 苏晚' }),
      flowNode('train', 'project_asset', 0, { asset_kind: 'scene', label: '车厢' }),
    ]
    const edges: Edge[] = inputs.map(({ id }, i) => ({
      id, source: id, target: 'v', data: { role: ['first_frame', 'tail_frame', 'tail_frame', 'singing'][i] || 'reference' },
    }))
    edges.push({ id: 'edit', source: 'v', target: 'next', data: { role: 'source_video' } })
    const changed = splitVideoEdges(edges, inputs, parts)
    const upstream = (target: string) => changed.filter(edge => edge.target === target).map(edge => edge.source)
    expect(upstream('v')).toEqual(['first', 'prev', 'audio', 'lin', 'su', 'train'])
    expect(upstream('b')).toEqual(['su', 'train'])
    expect(upstream('c')).toEqual(['end'])
    expect(changed.find(e => e.id === 'edit')).toEqual({ ...edges.at(-1), source: 'c' })
    expect(new Set(changed.map(e => e.id)).size).toBe(changed.length)
    expect(edges[1].target).toBe('v')
  })

  it('keeps one-click generation on outputs and defaults to the latest output', () => {
    const nodes = [
      flowNode('video-old', 'video_generation', 760),
      flowNode('output-old', 'output', 1100),
      flowNode('image-new', 'image_generation', 1400),
      flowNode('output-new', 'output', 1800),
    ]

    const targets = generationTargetNodes(nodes)

    expect(targets.map((node) => node.id)).toEqual([
      'output-old',
      'output-new',
    ])
    expect(resolveGenerationTargetId(targets, '', null)).toBe('output-new')
    expect(resolveGenerationTargetId(targets, '', 'output-old')).toBe(
      'output-old',
    )
    expect(resolveGenerationTargetId(targets, 'output-old', null)).toBe(
      'output-old',
    )
    expect(resolveGenerationTargetId(targets, 'video-old', null)).toBe(
      'output-new',
    )
  })

  it('runs a new Agent workflow output when the requested target is stale', () => {
    const workflowNodes = buildWorkflowNodes(
      action,
      null,
      'agent-run',
      { x: 100, y: 120 },
    )
    const nodes = [
      flowNode('output-old', 'output', 80),
      ...workflowNodes,
    ]
    const workflowOutput = workflowNodes.at(-1)

    expect(workflowOutput?.data.nodeType).toBe('output')
    expect(
      resolveAgentGenerationTarget(
        nodes,
        'output-removed',
        workflowOutput?.id || '',
      ),
    ).toBe(workflowOutput?.id)
    expect(
      resolveAgentGenerationTarget(
        nodes,
        workflowOutput?.id || '',
        workflowOutput?.id || '',
      ),
    ).toBe(workflowOutput?.id)
    expect(resolveAgentGenerationTarget(nodes, '', '')).toBe(
      workflowOutput?.id,
    )
    expect(
      resolveAgentGenerationTarget(
        [...nodes, flowNode('video-direct', 'video_generation', 2400)],
        'video-direct',
        workflowOutput?.id || '',
      ),
    ).toBe('video-direct')
  })

  it('preserves every complete backend shot prompt in six video nodes', () => {
    const nodes = buildWorkflowNodes(
      backendAction,
      null,
      'backend',
      { x: 100, y: 120 },
    )
    const videos = nodes.filter(
      (node) => node.data.nodeType === 'video_generation',
    )

    expect(videos).toHaveLength(6)
    videos.forEach((video, index) => {
      expect(video.data.prompt).toBe(backendShots[index].video_prompt)
      expect(video.data.source_prompt).toBe(backendShots[index].video_prompt)
      expect(video.data.params).toMatchObject({
        duration: 10,
        generate_audio: true,
        lyrics: backendShots[index].lyrics,
        music_style: backendAction.music_style,
      })
    })
  })

  it('builds one full-song vocal node and a role-aware singing DAG', () => {
    const nodes = buildWorkflowNodes(
      backendAction,
      null,
      'singing',
      { x: 100, y: 120 },
    )
    const audio = nodes.find(
      (node) => node.data.nodeType === 'audio_generation',
    )
    const videos = nodes.filter(
      (node) => node.data.nodeType === 'video_generation',
    )
    const connections = workflowConnections(nodes)
    const audioEdges = connections.filter(
      (connection) => connection.source === audio?.id,
    )

    expect(nodes.map((node) => node.data.nodeType)).toEqual([
      'prompt',
      'image_generation',
      'audio_generation',
      ...Array.from({ length: 6 }, () => 'video_generation'),
      'output',
    ])
    expect(audio?.data.params).toMatchObject({
      duration: 60,
      instrumental: false,
      language: 'zh',
      lyrics: backendAction.lyrics,
      generate_audio: true,
    })
    expect(audio?.data.model_str).toBe(
      'acemusic:acemusic/acestep-v1.5-turbo',
    )
    expect(videos.map((video) => video.data.params?.audio_start_seconds)).toEqual(
      [0, 10, 20, 30, 40, 50],
    )
    expect(audioEdges).toEqual(
      videos.map((video) => ({
        source: audio?.id,
        target: video.id,
        role: 'singing',
      })),
    )
    expect(
      connections.some(
        (connection) =>
          connection.source === nodes[1].id &&
          connection.target === videos[0].id &&
          connection.role === 'first_frame',
      ),
    ).toBe(true)
    expect(
      connections.filter((connection) => connection.role === 'tail_frame'),
    ).toHaveLength(5)
    expect(connections.at(-1)).toEqual({
      source: videos.at(-1)?.id,
      target: nodes.at(-1)?.id,
    })
  })

  it('uses the voice owner without giving a silent or off-screen character a speaking cue', () => {
    const shot = { ...shots[0], lyrics: '', speaker: '林逸', dialogue: '她认识我？', video_prompt: '林逸转眼望向车窗。' }
    const thought = workflowVideoPrompt({ ...shot, audio_mode: 'voiceover' })
    expect(thought).toContain('林逸（画外音）：她认识我？')
    expect(thought).toContain('闭口')
    expect(thought).not.toContain('唯一主说话人')
    expect(workflowVideoPrompt({ ...shot, audio_mode: 'silent' })).not.toContain('她认识我？')
  })

  it('keeps an off-camera line audible without bringing the speaker into the reverse shot', () => {
    const shot = { ...shots[0], lyrics: '', characters: ['林一'], speaker: '苏晚', dialogue: '别回头。', video_prompt: '林一握紧车票。' }
    const prompt = workflowVideoPrompt({ ...shot, audio_mode: 'dialogue' })
    expect(prompt).toContain('苏晚（画外音）：别回头。')
    expect(prompt).not.toContain('唯一主说话人')
    expect(workflowShotParams({ ...shot, audio_mode: 'dialogue' }).audio_mode).toBe('voiceover')
    expect(workflowShotParams({ ...shot, speaker: '@林一', audio_mode: 'dialogue' }).audio_mode).toBe('dialogue')
  })

  it('retains a short answer when the same word is part of the action', () => {
    const shot = { ...shots[0], lyrics: '', speaker: '林一', characters: ['林一'], dialogue: '好', video_prompt: '林一收好车票。' }
    expect(workflowVideoPrompt({ ...shot, audio_mode: 'dialogue' })).toContain('台词（林一）：好')
    expect(workflowVideoPrompt({ ...shot, audio_mode: 'voiceover' })).toContain('林一（画外音）：好')
    expect(workflowVideoPrompt({ ...shot, video_prompt: '林一：好', audio_mode: 'dialogue' }).match(/好/g)).toHaveLength(1)
    expect(workflowVideoPrompt({ ...shot, video_prompt: '画面：好天气', audio_mode: 'dialogue' })).toContain('台词（林一）：好')
    expect(workflowVideoPrompt({ ...shot, video_prompt: '林一说“好。”', audio_mode: 'dialogue' }).match(/好/g)).toHaveLength(1)
    expect(workflowVideoPrompt({ ...shot, video_prompt: '林一：[', dialogue: '[', audio_mode: 'dialogue' })).not.toContain('台词（林一）')
  })

  it('keeps speaker, scene and continuity fields on each video node', () => {
    const structuredShots: CanvasAgentWorkflowShot[] = [
      {
        label: '第 1 段',
        duration: 5,
        lyrics: '',
        video_prompt: '两人在雨夜客栈门口对话',
        scene_key: 'inn-door-night',
        scene: '雨夜客栈门口',
        characters: ['林一', '苏念'],
        speaker: '林一',
        dialogue: '先别进去。',
        props: ['油纸伞'],
        scene_change: true,
        continuity_notes: '苏念收起伞，林一保持站在门外',
      },
      {
        label: '第 2 段',
        duration: 4,
        lyrics: '',
        video_prompt: '苏念回头回答',
        scene_key: 'inn-door-night',
        scene: '雨夜客栈门口',
        characters: ['林一', '苏念'],
        speaker: '苏念',
        dialogue: '里面有人。',
        props: ['油纸伞'],
        scene_change: false,
        continuity_notes: '说话人切换为苏念，林一闭口',
      },
    ]
    const nodes = buildWorkflowNodes(
      {
        ...action,
        shots: structuredShots,
        lyrics: '',
        music_style: undefined,
        params: { ...action.params, generate_audio: true },
      },
      null,
      'roles',
      { x: 100, y: 120 },
    )
    const videos = nodes.filter(
      (node) => node.data.nodeType === 'video_generation',
    )

    expect(videos.map((node) => node.data.params)).toMatchObject(
      structuredShots.map(workflowShotParams),
    )
  })

  it('builds one horizontal video node per shot with its own prompt and duration', () => {
    const nodes = buildWorkflowNodes(
      action,
      null,
      'new',
      { x: 100, y: 120 },
    )
    const videos = nodes.filter(
      (node) => node.data.nodeType === 'video_generation',
    )

    expect(nodes.map((node) => node.data.nodeType)).toEqual([
      'prompt',
      'image_generation',
      'audio_generation',
      ...Array.from({ length: 6 }, () => 'video_generation'),
      'output',
    ])
    expect(videos).toHaveLength(6)
    videos.forEach((video, index) => {
      expect(video.data.prompt).toContain(shots[index].video_prompt)
      expect(video.data.prompt).toContain(shots[index].lyrics)
      expect(video.data.params?.duration).toBe(10)
      expect(video.data.params?.generate_audio).toBe(true)
      expect(video.data.params?.music_style).toBe(action.music_style)
      expect(video.position.x).toBe(100 + (index + 3) * WORKFLOW_NODE_GAP)
      expect(video.position.y).toBe(120)
    })
  })

  it('reuses the empty starter chain and replaces its first-video output edge', () => {
    const starter = [
      flowNode('prompt-old', 'prompt', 80, { prompt: '', status: 'idle' }),
      flowNode('image-old', 'image_generation', 420, { status: 'idle' }),
      flowNode('video-old', 'video_generation', 760, { status: 'idle' }),
      flowNode('output-old', 'output', 1100, { status: 'idle' }),
    ]
    const nodes = buildWorkflowNodes(
      action,
      starter,
      'new',
      starter[0].position,
    )
    const videos = nodes.filter(
      (node) => node.data.nodeType === 'video_generation',
    )
    const edges = removeWorkflowStarterOutputEdge(
      [
        { id: 'stale', source: 'video-old', target: 'output-old' },
        { id: 'image-video', source: 'image-old', target: 'video-old' },
        { id: 'other-branch', source: 'video-old', target: 'other' },
      ],
      starter,
    )

    expect(nodes.map((node) => node.id)).toEqual([
      'prompt-old',
      'image-old',
      'audio-new',
      'video-old',
      'video-2-new',
      'video-3-new',
      'video-4-new',
      'video-5-new',
      'video-6-new',
      'output-old',
    ])
    expect(videos).toHaveLength(6)
    expect(videos[0].data.prompt).toContain(shots[0].lyrics)
    expect(edges.map((edge) => edge.id)).toEqual([
      'image-video',
      'other-branch',
    ])
  })

  it('reconnects the reused starter as one exact acyclic chain', () => {
    const starter = [
      flowNode('prompt-old', 'prompt', 80, { prompt: '', status: 'idle' }),
      flowNode('image-old', 'image_generation', 420, { status: 'idle' }),
      flowNode('video-old', 'video_generation', 760, { status: 'idle' }),
      flowNode('output-old', 'output', 1100, { status: 'idle' }),
    ]
    const nodes = buildWorkflowNodes(
      backendAction,
      starter,
      'audit',
      starter[0].position,
    )
    const starterEdges: Edge[] = [
      { id: 'prompt-image', source: 'prompt-old', target: 'image-old' },
      { id: 'image-video', source: 'image-old', target: 'video-old' },
      { id: 'stale', source: 'video-old', target: 'output-old' },
      { id: 'stale-copy', source: 'video-old', target: 'output-old' },
      { id: 'unrelated', source: 'video-old', target: 'reference-old' },
    ]
    const finalEdges = appendWorkflowConnections(
      nodes,
      removeWorkflowStarterOutputEdge(starterEdges, starter),
    )
    const workflowIds = new Set(nodes.map((node) => node.id))
    const workflowEdgePairs = finalEdges
      .filter(
        (edge) => workflowIds.has(edge.source) && workflowIds.has(edge.target),
      )
      .map(edgePair)
    const expectedChain = workflowConnections(nodes).map(edgePair)

    expect(workflowEdgePairs).toEqual(expectedChain)
    expect(finalEdges.map(edgePair)).toContain('video-old->reference-old')
    expect(finalEdges.filter(
      (edge) => edge.source === 'video-old' && edge.target === 'output-old',
    )).toHaveLength(0)
    expect(new Set(finalEdges.map(edgePair))).toEqual(
      new Set([
        ...expectedChain,
        'video-old->reference-old',
      ]),
    )
    expect(new Set(finalEdges.map(edgePair)).size).toBe(finalEdges.length)
    expect(hasCycle(nodes.map((node) => node.id), finalEdges)).toBe(false)
  })

  it('keeps all seven shot durations when the source totals 65 seconds', () => {
    const durations = [10, 10, 9, 9, 9, 9, 9]
    const sevenShots = durations.map((duration, index) =>
      backendShot(index + 1, 7, duration, `第 ${index + 1} 段旁白`),
    )
    const sevenShotAction = {
      ...backendAction,
      name: '65 秒七段',
      shots: sevenShots,
      params: {
        ...backendAction.params,
        generate_audio: false,
      },
    } satisfies CanvasAgentAction
    const nodes = buildWorkflowNodes(
      sevenShotAction,
      null,
      'seven',
      { x: 100, y: 120 },
    )
    const videos = nodes.filter(
      (node) => node.data.nodeType === 'video_generation',
    )

    expect(nodes).toHaveLength(10)
    expect(videos).toHaveLength(7)
    expect(videos.map((video) => video.data.params?.duration)).toEqual(
      durations,
    )
    expect(
      videos.reduce(
        (total, video) => total + Number(video.data.params?.duration || 0),
        0,
      ),
    ).toBe(65)
    expect(videos.every(
      (video) => video.data.params?.generate_audio === false,
    )).toBe(true)
    expect(videos.every(
      (video) => video.data.params?.ratio === '9:16',
    )).toBe(true)
    expect(videos.every(
      (video) => video.data.params?.resolution === '720p',
    )).toBe(true)
  })

  it('starts a non-starter workflow to the right of the current layout', () => {
    expect(
      workflowStartPosition([
        flowNode('left', 'prompt', 80),
        flowNode('right', 'video_generation', 1200),
      ]),
    ).toEqual({ x: 1200 + WORKFLOW_NODE_GAP, y: 100 })
  })
})
