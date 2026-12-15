const assert = require('node:assert/strict')
const test = require('node:test')

const {
  ComfyAgent,
  comfyHistoryError,
  uploadReferenceMedia,
} = require('../agent.cjs')

test('session updates wake a waiting agent loop', async () => {
  const agent = new ComfyAgent()
  let ticks = 0
  agent._tick = async () => {
    ticks += 1
  }

  agent.start()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(ticks, 1)

  agent.setSession({
    apiBase: 'http://127.0.0.1:8100',
    token: 'test-token',
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(ticks, 2)

  agent.stopping = true
  agent._wake()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(agent.running, false)
})

test('running ComfyUI job renews its desktop lease', async () => {
  const calls = []
  const agent = new ComfyAgent()
  agent._fetch = async (path) => {
    calls.push(path)
  }

  await agent._renewJobLease({ id: 'job-12345678' })

  assert.deepEqual(calls, ['/comfy/agent/jobs/job-12345678/heartbeat'])
})

test('surfaces the ComfyUI execution error instead of polling forever', () => {
  const message = comfyHistoryError({
    status: {
      status_str: 'error',
      messages: [
        ['execution_start', {}],
        [
          'execution_error',
          {
            node_type: 'TE_Qwen_Image_2_1_Prompt_Enhancer',
            exception_message: '请在节点中填写 API Key',
          },
        ],
      ],
    },
  })

  assert.equal(message, '请在节点中填写 API Key')
})

test('uploads reference audio through ComfyUI and writes the returned name', async () => {
  const originalFetch = global.fetch
  let uploadForm
  global.fetch = async (url, options = {}) => {
    if (url === 'http://shotfilm/voice.mp3') {
      return new Response(new Blob(['voice'], { type: 'audio/mpeg' }), {
        status: 200,
      })
    }
    if (url === 'http://comfy/upload/image') {
      uploadForm = options.body
      return new Response(
        JSON.stringify({ name: 'voice.mp3', subfolder: 'shotfilm' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    throw new Error(`unexpected fetch: ${url}`)
  }

  try {
    const job = {
      prompt_json: {
        316: {
          inputs: {
            'ref_audios.ref_audio_0': ['500', 0],
          },
        },
        500: { inputs: { audio: '' } },
      },
      reference_uploads: [
        {
          url: 'http://shotfilm/voice.mp3',
          path: '500.inputs.audio',
          filename: 'shotfilm_audio_1.mp3',
          kind: 'audio',
        },
      ],
    }

    await uploadReferenceMedia('http://comfy', job)

    assert.equal(job.prompt_json[500].inputs.audio, 'shotfilm/voice.mp3')
    assert.equal(uploadForm.get('image').name, 'shotfilm_audio_1.mp3')
  } finally {
    global.fetch = originalFetch
  }
})

test('uploads H3 V2V source video through ComfyUI and writes the returned name', async () => {
  const originalFetch = global.fetch
  let uploadForm
  global.fetch = async (url, options = {}) => {
    if (url === 'http://shotfilm/static/source.mp4') {
      return new Response(new Blob(['video'], { type: 'video/mp4' }), {
        status: 200,
      })
    }
    if (url === 'http://comfy/upload/image') {
      uploadForm = options.body
      return new Response(
        JSON.stringify({ name: 'source.mp4', subfolder: 'shotfilm' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    throw new Error(`unexpected fetch: ${url}`)
  }

  try {
    const job = {
      prompt_json: {
        10: { inputs: { video: 'sample.mp4' } },
      },
      reference_uploads: [
        {
          url: 'http://shotfilm/static/source.mp4',
          path: '10.inputs.video',
          filename: 'shotfilm_source_video.mp4',
          kind: 'video',
        },
      ],
    }

    await uploadReferenceMedia('http://comfy', job)

    assert.equal(job.prompt_json[10].inputs.video, 'shotfilm/source.mp4')
    assert.equal(uploadForm.get('image').name, 'shotfilm_source_video.mp4')
  } finally {
    global.fetch = originalFetch
  }
})
