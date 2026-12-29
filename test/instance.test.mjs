import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import {
	Module as SoundtrackInstance,
	assertDefinitionsAreValid,
	startModule,
	upgradeScripts,
} from './companion-host.mjs'
import { badNetwork } from './bad-network.mjs'

const cleanups = []
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()()
})

async function waitFor(check, message) {
	for (let i = 0; i < 500; i++) {
		if (check()) return
		await sleep(10)
	}
	assert.fail(`Timed out waiting for ${message}`)
}

const edges = (...nodes) => ({ edges: nodes.map((node) => ({ node })) })

const playback = {
	soundZone: 'zone1',
	state: 'playing',
	volume: 7,
	progress: { progressMs: 30000 },
	playbackMode: 'SMART_SHUFFLE',
	current: {
		start: '2026-01-01T00:00:00Z',
		playable: { id: 't1', title: 'Song', durationMs: 125000, explicit: true, artists: [{ id: 'a1', name: 'Band' }] },
		source: { __typename: 'ScheduleSource', schedule: { id: 's1', name: 'Day' }, playlist: { id: 'p1', name: 'Pop' } },
	},
	upcoming: [],
}

// A fake Soundtrack API: queries and mutations over HTTP, and the playback subscription over a WebSocket
async function fakeSoundtrack({ libraryFails = false } = {}) {
	const api = { mutations: [], sockets: [], subscriptions: 0, libraryFails }
	const answer = (query) => {
		if (query.includes('mutation')) {
			api.mutations.push(query)
			return { data: {} }
		}
		if (query.includes('soundZones(')) {
			return { data: { me: { accounts: edges({ soundZones: edges({ id: 'zone1', name: 'Lobby' }) }) } } }
		}
		if (api.libraryFails) return { errors: [{ message: 'unavailable' }] }
		if (query.includes('soundZone(')) return { data: { soundZone: { account: { id: 'acc1' } } } }
		if (query.includes('musicLibrary(')) {
			const musicLibrary = { playlists: edges({ id: 'p1', name: 'Pop' }), schedules: edges({ id: 's1', name: 'Day' }) }
			return { data: { musicLibrary } }
		}
		if (query.includes('getAccountAnnouncements(')) {
			return { data: { getAccountAnnouncements: [{ id: 'n1', name: 'Closing' }] } }
		}
		return { errors: [{ message: `Unexpected query: ${query}` }] }
	}
	const server = http.createServer(async (request, response) => {
		let body = ''
		for await (const chunk of request) body += chunk
		response.setHeader('content-type', 'application/json')
		response.end(JSON.stringify(answer(JSON.parse(body).query)))
	})
	const wss = new WebSocketServer({ server, handleProtocols: () => 'graphql-transport-ws' })
	wss.on('connection', (socket) => {
		api.sockets.push(socket)
		socket.on('message', (data) => {
			const message = JSON.parse(data)
			if (message.type === 'connection_init') socket.send(JSON.stringify({ type: 'connection_ack' }))
			if (message.type === 'ping') socket.send(JSON.stringify({ type: 'pong' }))
			if (message.type === 'subscribe') {
				api.subscriptions++
				api.subscriptionId = message.id
				const payload = { data: { playbackUpdate: { playback } } }
				socket.send(JSON.stringify({ id: message.id, type: 'next', payload }))
			}
		})
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	SoundtrackInstance.ENDPOINTS.http = `http://127.0.0.1:${server.address().port}/v2`
	SoundtrackInstance.ENDPOINTS.ws = `ws://127.0.0.1:${server.address().port}/v2`
	cleanups.push(() => {
		api.sockets.forEach((socket) => socket.terminate())
		wss.close()
		server.closeAllConnections()
		server.close()
	})
	return api
}

// Construct the instance the way Companion's host does, recording what it reports
function createInstance() {
	const t = { statuses: [], variables: {}, logs: [] }
	t.instance = new SoundtrackInstance({
		_isInstanceContext: true,
		id: 'test',
		label: 'soundtrack',
		updateStatus: (status) => t.statuses.push(status),
		setActionDefinitions: (definitions) => (t.actions = definitions),
		setFeedbackDefinitions: (definitions) => (t.feedbacks = definitions),
		setVariableDefinitions: (definitions) => (t.variableDefinitions = definitions),
		setVariableValues: (values) => Object.assign(t.variables, values),
		setPresetDefinitions: (structure, presets) => Object.assign(t, { structure, presets }),
		checkAllFeedbacks: () => {},
		checkFeedbacks: () => {},
	})
	t.instance.log = (level, message) => t.logs.push({ level, message })
	cleanups.push(() => t.instance.destroy())
	t.run = (actionId, options = {}) => t.actions[actionId].callback({ actionId, options })
	t.check = (feedbackId, options = {}) => t.feedbacks[feedbackId].callback({ feedbackId, options })
	return t
}

async function connect() {
	const t = createInstance()
	await t.instance.init({ zone_id: 'zone1' }, false, { api_key: 'key' })
	await waitFor(() => t.variables.playback_state && t.instance.announcements.length > 0, 'playback and the library')
	return t
}

test('without an API key it reports a bad config', async () => {
	const t = createInstance()
	await t.instance.init({}, true, undefined)
	assert.equal(t.statuses.at(-1), 'bad_config')
	await assert.rejects(t.run('play'), /set an API key/)
})

test('it connects, loads the library and shows playback', async () => {
	await fakeSoundtrack()
	const t = await connect()
	assert.equal(t.statuses.at(-1), 'ok')
	assert.equal(t.variables.current_track_title, 'Song')
	assert.equal(t.variables.current_track_duration_mm_ss, '2:05')
	assert.equal(t.variables.playback_remaining_mm_ss, '1:35')
	assert.equal(t.variables.upcoming_track_title, undefined)
	for (const id of Object.keys(t.variables)) assert.ok(t.variableDefinitions[id], `${id} is not defined`)
})

test('feedbacks follow playback', async () => {
	await fakeSoundtrack()
	const t = await connect()
	assert.equal(t.check('playback_state', { state: 'playing' }), true)
	assert.equal(t.check('playback_mode', { mode: 'SMART_SHUFFLE' }), true)
	assert.equal(t.check('playback_mode', { mode: 'SHUFFLE' }), false)
	assert.equal(t.check('playback_source_playlist', { playlist: 'p1' }), true)
	assert.equal(t.check('playback_source_schedule', { schedule: 's1' }), true)
	assert.equal(t.check('current_track_explicit'), true)
})

test('actions send the expected mutations', async () => {
	const api = await fakeSoundtrack()
	const t = await connect()
	await t.run('set_volume', { volume: 12 })
	assert.match(api.mutations.at(-1), /setVolume\(input: \{soundZone: "zone1", volume: 12\}\)/)
	const track = { setTrackIndex: true, sourceTrackIndex: 3 }
	await t.run('assign_playlist', { playlist: 'p1', immediate: true, ...track })
	assert.match(api.mutations.at(-1), /source: "p1", immediate: true, sourceTrackIndex: 3\}/)
	await t.run('assign_source', { source: ' x"y ', immediate: false, ...track, setTrackIndex: false })
	assert.match(api.mutations.at(-1), /source: "x\\"y", immediate: false\}/)
	await t.run('assign_schedule', { schedule: 's1', immediate: false })
	assert.match(api.mutations.at(-1), /source: "s1", immediate: false\}/)
	await t.run('play_track', { track: 't9', immediate: true })
	assert.match(api.mutations.at(-1), /tracks: \["t9"\], immediate: true/)
	await t.run('play_announcement', { announcement: 'n1', immediate: false })
	assert.match(api.mutations.at(-1), /tracks: \["n1"\], immediate: false/)
})

test('library dropdowns accept saved IDs that are not in the list', async () => {
	// Companion refuses an action if a dropdown value isn't a choice, unless custom values are allowed
	const t = createInstance()
	await t.instance.init({}, true, undefined)
	for (const [definitions, id, option] of [
		[t.actions, 'assign_playlist', 'playlist'],
		[t.actions, 'assign_schedule', 'schedule'],
		[t.actions, 'play_announcement', 'announcement'],
		[t.feedbacks, 'playback_source_playlist', 'playlist'],
		[t.feedbacks, 'playback_source_schedule', 'schedule'],
	]) {
		const field = definitions[id].options.find((o) => o.id === option)
		assert.deepEqual(field.choices, [])
		assert.equal(field.allowCustom, true, id)
	}
})

test('it reconnects after a dropped connection and reloads a failed library', async () => {
	const api = await fakeSoundtrack({ libraryFails: true })
	const t = createInstance()
	await t.instance.init({ zone_id: 'zone1' }, false, { api_key: 'key' })
	await waitFor(() => t.statuses.at(-1) === 'unknown_warning', 'the library warning')
	api.libraryFails = false
	api.sockets[0].terminate()
	await waitFor(() => api.subscriptions === 2 && t.statuses.at(-1) === 'ok', 'the reconnect')
	assert.equal(t.instance.playlists.length, 1)
})

test('presets reference real definitions and give every option', async () => {
	await fakeSoundtrack()
	const t = await connect()
	const names = t.structure.map((section) => section.name)
	assert.deepEqual(names, ['Transport', 'Now Playing', 'Playlists', 'Schedules', 'Announcements'])
	const listed = t.structure.flatMap((section) => section.definitions)
	assert.deepEqual([...listed].sort(), Object.keys(t.presets).sort())
	const checkOptions = (definition, options, label) => {
		const expected = definition.options.map((option) => option.id).sort()
		assert.deepEqual(Object.keys(options).sort(), expected, label)
	}
	for (const [id, preset] of Object.entries(t.presets)) {
		assert.equal(preset.type, 'simple')
		for (const action of preset.steps[0].down) checkOptions(t.actions[action.actionId], action.options, id)
		for (const feedback of preset.feedbacks) checkOptions(t.feedbacks[feedback.feedbackId], feedback.options, id)
	}
})

test('an unreachable API gives the reason, and keeps the zone names', async () => {
	await fakeSoundtrack()
	const t = await connect()
	SoundtrackInstance.ENDPOINTS.http = 'http://127.0.0.1:1/v2'
	await t.instance.init({ zone_id: 'zone1' }, false, { api_key: 'key' })
	assert.ok(t.logs.some(({ message }) => /Error getting zones: fetch failed: ./.test(message)))
	await assert.rejects(t.run('play'), /fetch failed: ./)
	assert.deepEqual(t.instance.zones, [{ id: 'zone1', label: 'Lobby' }])
	await t.instance.init({ zone_id: 'zone1' }, false, { api_key: 'another key' })
	assert.deepEqual(t.instance.zones, [])
})

// Run every upgrade script in order, as Companion does for a connection from an old version
function upgrade({ config = null, secrets, actions = [] }) {
	const results = upgradeScripts.map((script) => script({}, { config, secrets, actions, feedbacks: [] }))
	return { results, actions }
}
const value = (v) => ({ isExpression: false, value: v })
const action = (actionId, options) => ({ actionId, options })

test('an API key in an old config moves to the secrets', () => {
	const { results } = upgrade({ config: { api_key: 'key', zone_id: 'zone1' } })
	assert.deepEqual(results[0].updatedConfig, { zone_id: 'zone1' })
	assert.deepEqual(results[0].updatedSecrets, { api_key: 'key' })
})

test('saved volumes and track indexes become numbers or expressions', () => {
	const { actions } = upgrade({
		actions: [
			action('set_volume', { volume: value('8') }),
			action('set_volume', { volume: value('$(custom:volume)') }),
			action('set_volume', { volume: value('1$(custom:digit)') }),
			action('set_volume', { volume: value(5) }),
			action('assign_playlist', { playlist: value('p1'), sourceTrackIndex: value('') }),
			action('assign_source', { source: value('$(custom:source)'), sourceTrackIndex: value('4') }),
			action('assign_playlist', { playlist: value('p1') }),
		],
	})
	assert.deepEqual(actions[0].options.volume, value(8))
	assert.deepEqual(actions[1].options.volume, { isExpression: true, value: '$(custom:volume)' })
	assert.deepEqual(actions[2].options.volume, { isExpression: true, value: 'parseVariables("1$(custom:digit)")' })
	assert.deepEqual(actions[3].options.volume, value(5))
	assert.deepEqual(actions[4].options.sourceTrackIndex, value(0))
	assert.deepEqual(actions[5].options, { source: value('$(custom:source)'), sourceTrackIndex: value(4) })
	assert.deepEqual(actions[6].options, { playlist: value('p1') })
})

// Start the module as Companion does, with a config saved by the given version
async function startSaved(saved) {
	const api = await fakeSoundtrack()
	const t = await startModule(saved)
	cleanups.push(() => t.destroy())
	await waitFor(() => t.variables.playback_state && Object.keys(t.presets).length > 0, 'playback and the library')
	return { api, t }
}
const current = { config: { zone_id: 'zone1' }, secrets: { api_key: 'key' } }

test('a config from before v2.2.0 connects without entering the API key again', async () => {
	const { t } = await startSaved({ config: { api_key: 'key', zone_id: 'zone1' }, upgradeIndex: -1 })
	assert.equal(t.status(), 'ok')
	assert.deepEqual([t.config, t.secrets], [{ zone_id: 'zone1' }, { api_key: 'key' }])
})

test('Companion accepts every default and preset', async () => {
	const { t } = await startSaved(current)
	await assertDefinitionsAreValid(t)
})

test('buttons saved by older versions still work', async () => {
	const { api, t } = await startSaved(current)
	const check = async (actionId, options, expected, context) => {
		await t.runSaved(actionId, options, context)
		assert.match(api.mutations.at(-1), expected, JSON.stringify(options))
	}
	await check('set_volume', { volume: '8' }, /volume: 8\}/)
	await check('set_volume', { volume: '99' }, /volume: 16\}/)
	await check('set_volume', { volume: '$(custom:volume)' }, /volume: 8\}/, {
		expressions: { '$(custom:volume)': '8.4' },
	})
	// The saved playlist isn't in the library any more
	await check('assign_playlist', { playlist: 'old', immediate: true }, /source: "old", immediate: true\}/)
	const track = { playlist: 'old', immediate: true, sourceTrackIndex: '' }
	await check('assign_playlist', { ...track, setTrackIndex: false }, /immediate: true\}/)
	await check('assign_playlist', { ...track, setTrackIndex: true, sourceTrackIndex: '4' }, /sourceTrackIndex: 4\}/)
	await check('play_announcement', { announcement: 'old', immediate: false }, /tracks: \["old"\]/)
	// These never worked, and Companion now says why on the button
	const empty = { expressions: { 'parseVariables("")': '' } }
	await assert.rejects(t.runSaved('set_volume', { volume: '' }, empty), /Companion refuses set_volume/)
	await assert.rejects(t.runSaved('assign_playlist', { playlist: '', immediate: false }), /Companion refuses/)
})

test('buttons light up when playback changes', async () => {
	const { api, t } = await startSaved(current)
	const paused = await t.feedback('playback_state', { state: 'paused' })
	assert.equal(paused(), false)
	const payload = { data: { playbackUpdate: { playback: { ...playback, state: 'paused' } } } }
	api.sockets[0].send(JSON.stringify({ id: api.subscriptionId, type: 'next', payload }))
	await waitFor(() => paused() === true, 'the feedback')
})

// Put a network that can fail in front of the fake API, with short timeouts
async function failingNetwork() {
	const { ENDPOINTS, TIMING } = SoundtrackInstance
	const timing = { ...TIMING }
	Object.assign(TIMING, {
		keepAliveMs: 200,
		pongTimeoutMs: 200,
		connectTimeoutMs: 300,
		closeTimeoutMs: 300,
		requestTimeoutMs: 300,
	})
	cleanups.push(() => Object.assign(TIMING, timing))
	const network = await badNetwork(Number(new URL(ENDPOINTS.http).port))
	cleanups.push(() => network.close())
	ENDPOINTS.http = `http://127.0.0.1:${network.port}/v2`
	ENDPOINTS.ws = `ws://127.0.0.1:${network.port}/v2`
	return network
}

test('it recovers after the network fails without closing the connection', async () => {
	const api = await fakeSoundtrack()
	const network = await failingNetwork()
	const t = await connect()
	network.freeze()
	await waitFor(() => t.statuses.at(-1) === 'connecting', 'the outage')
	await assert.rejects(t.run('play'), /timeout/)
	const opened = network.opened
	await waitFor(() => network.opened >= opened + 2, 'more than one attempt')
	network.restore()
	for (let i = 0; i < 3 && t.statuses.at(-1) !== 'ok'; i++) {
		await waitFor(() => t.statuses.at(-1) === 'ok', 'recovery').catch(() => {})
	}
	await waitFor(() => api.subscriptions === 2, 'the new subscription')
	assert.equal(t.statuses.at(-1), 'ok')
})

test('starting during an outage does not hang, and connects once it ends', async () => {
	const api = await fakeSoundtrack()
	const network = await failingNetwork()
	network.freeze()
	const t = createInstance()
	const started = Date.now()
	await t.instance.init({ zone_id: 'zone1' }, false, { api_key: 'key' })
	assert.ok(Date.now() - started < 2000)
	network.restore()
	await waitFor(() => api.subscriptions === 1, 'the subscription')
	await waitFor(() => t.statuses.at(-1) === 'ok', 'connection')
})
