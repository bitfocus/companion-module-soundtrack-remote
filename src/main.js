const { InstanceBase, InstanceStatus } = require('@companion-module/base')
const { GraphQLClient } = require('graphql-request')
const WebSocket = require('ws')
const { createClient } = require('graphql-ws')
const UpdateActions = require('./actions')
const UpdateVariables = require('./variables')
const UpdateFeedbacks = require('./feedbacks')
const UpdatePresets = require('./presets')
const { gqlString } = require('./util')

const ENDPOINTS = {
	http: 'https://api.soundtrackyourbrand.com/v2',
	ws: 'wss://api.soundtrackyourbrand.com/v2/graphql-transport-ws',
}
const TIMING = {
	keepAliveMs: 15000,
	pongTimeoutMs: 5000,
	// Give up on a connection attempt or a request that gets no answer, instead of waiting on a dead network
	connectTimeoutMs: 15000,
	closeTimeoutMs: 5000,
	requestTimeoutMs: 30000,
}
const maxRetryDelayMs = 30000
const restartDelayMs = 60000
const resubscribeDelayMs = 2000

// Fields requested for both the current and the upcoming track
const playableFields = `
  start
  playable {
    ... on Track {
      id
      title
      version
      durationMs
      explicit
      recognizability
      album {
        id
        title
      }
      artists {
        id
        name
      }
    }
  }
  source {
    __typename
    ... on Playlist {
      id
      name
      shortDescription
    }
    ... on ScheduleSource {
      schedule {
        id
        name
        shortDescription
      }
      playlist {
        id
        name
        shortDescription
      }
    }
  }`

function errorMessage(error) {
	// graphql-ws rejects with an array of GraphQL errors when the server reports one
	if (Array.isArray(error)) return error.map((e) => e?.message ?? JSON.stringify(e)).join('; ')
	if (error?.message) {
		// fetch only says "fetch failed", and gives the reason as the cause
		const cause = error.cause?.message || error.cause?.code
		return cause ? `${error.message}: ${cause}` : error.message
	}
	if (error?.reason) return `${error.code ?? ''} ${error.reason}`.trim()
	if (error?.code) return `WebSocket closed with code ${error.code}`
	return String(error)
}

// The key was refused: a 4403 close (which graphql-ws would retry) or an HTTP 401/403 to the WebSocket upgrade
function isAuthFailure(event) {
	return event?.code === 4403 || /^Unexpected server response: 40[13]$/.test(event?.message ?? '')
}

// graphql-ws can't pass options to the WebSocket itself
class TimedWebSocket extends WebSocket {
	constructor(url, protocols) {
		super(url, protocols, { handshakeTimeout: TIMING.connectTimeoutMs, closeTimeout: TIMING.closeTimeoutMs })
	}
}

class SoundtrackInstance extends InstanceBase {
	constructor(internal) {
		super(internal)
		this.wsClient = null
		this.client = null
		this.pollTimer = null
		this.zones = []
		this.playlists = []
		this.schedules = []
		this.announcements = []
		this.supportsAnnouncements = false
		this.secrets = {}
		this.initGeneration = 0
		this.libraryError = null
		this.wsConnected = false
		this.restartPending = false
		this.resubscribeAttempts = 0
		this.playbackIterator = null
		this.resetPlaybackState()
	}

	resetPlaybackState() {
		this.playback = {}
		this.currentTrack = {}
		this.upcomingTrack = {}
		this.progressS = 0
		this.durationS = 0
		this.lastUpdate = new Date()
	}

	async init(config, _isFirstInit, secrets) {
		this.config = config
		this.secrets = secrets ?? {}
		this.teardown()
		// A newer init (or destroy) may start while this one is waiting on the network
		const generation = ++this.initGeneration
		this.libraryError = null

		// Register definitions straight away so saved buttons resolve while the library loads
		this.updateActions()
		this.updateFeedbacks()
		this.updateVariables()
		this.updatePresets()

		const apiKey = this.secrets.api_key
		if (!apiKey) {
			this.updateStatus(InstanceStatus.BadConfig, 'API Key not set')
			return
		}

		// HTTP GraphQL client for queries and mutations
		this.client = new GraphQLClient(ENDPOINTS.http, {
			headers: { authorization: `Basic ${apiKey}` },
			fetch: async (url, options) => {
				try {
					return await fetch(url, { ...options, signal: AbortSignal.timeout(TIMING.requestTimeoutMs) })
				} catch (error) {
					throw new Error(errorMessage(error))
				}
			},
		})

		// Keep the zone names through a failed lookup, unless they belong to another API key
		if (apiKey !== this.zonesApiKey) this.zones = []
		this.zonesApiKey = apiKey

		// Keep the zone dropdown populated whenever an API key is set
		const zonesLoaded = await this.getZones()
		if (generation !== this.initGeneration) return

		if (!this.config.zone_id) {
			// A failed zone list already reported "check the API key"; keep that rather than blaming the zone
			if (zonesLoaded) {
				this.updateStatus(InstanceStatus.BadConfig, 'Zone ID not set. Pick a zone in the connection config.')
			}
			return
		}

		if (zonesLoaded && !this.zones.some((zone) => zone.id === this.config.zone_id)) {
			this.log('warn', `Zone ${this.config.zone_id} is not in the zone list for this API key`)
		}

		this.updateStatus(InstanceStatus.Connecting)

		// WebSocket client for subscriptions
		let activeSocket = null
		const wsClient = createClient({
			url: ENDPOINTS.ws,
			webSocketImpl: TimedWebSocket,
			connectionAckWaitTimeout: TIMING.connectTimeoutMs,
			connectionParams: {
				Authorization: `Basic ${apiKey}`,
			},
			// Ping the server so a silently dropped connection is noticed and re-established
			keepAlive: TIMING.keepAliveMs,
			retryAttempts: Infinity,
			// graphql-ws gives up on network errors (refused connection, DNS failure) by default, so retry those
			// too. A refused key is fatal so the status says so and the restart takes over
			shouldRetry: (event) => !isAuthFailure(event),
			retryWait: async (retries) => {
				const delay = Math.min(1000 * 2 ** retries, maxRetryDelayMs) + Math.random() * 1000
				await new Promise((resolve) => setTimeout(resolve, delay))
			},
			on: {
				connected: (socket) => (activeSocket = socket),
				ping: (received) => {
					if (received || this.wsClient !== wsClient) return
					clearTimeout(this.pongTimer)
					this.pongTimer = setTimeout(() => {
						if (activeSocket?.readyState === WebSocket.OPEN) {
							this.log('warn', 'No reply from Soundtrack, reconnecting')
							// Drop the dead socket at once instead of waiting for a closing handshake;
							// graphql-ws retries the abnormal close and resubscribes
							activeSocket.terminate()
						}
					}, TIMING.pongTimeoutMs)
				},
				pong: (received) => {
					if (received && this.wsClient === wsClient) clearTimeout(this.pongTimer)
				},
			},
		})
		this.wsClient = wsClient

		wsClient.on('connecting', (isRetry) => {
			if (this.wsClient !== wsClient || !isRetry) return
			this.updateStatus(InstanceStatus.Connecting, 'Reconnecting')
		})
		wsClient.on('connected', () => {
			if (this.wsClient !== wsClient) return
			this.log('debug', 'WebSocket connected')
			this.wsConnected = true
			if (this.libraryError) {
				this.updateStatus(InstanceStatus.UnknownWarning, this.libraryError)
				// The library may have failed because of the outage that just ended, so try again
				this.reloadLibrary(wsClient).catch((error) => {
					this.log('error', 'Error reloading library: ' + errorMessage(error))
				})
			} else {
				this.updateStatus(InstanceStatus.Ok)
			}
		})
		wsClient.on('error', (error) => {
			if (this.wsClient !== wsClient) return
			// A close always follows, and the closed handler reports the reconnect
			this.log('error', 'WebSocket error: ' + errorMessage(error))
		})
		wsClient.on('closed', () => {
			if (this.wsClient !== wsClient) return
			this.log('debug', 'WebSocket connection closed')
			this.wsConnected = false
			// After the subscription has ended graphql-ws does not reconnect; keep the status the module set
			if (this.restartPending) return
			// Otherwise graphql-ws waits before reconnecting, so show that a reconnect is coming
			this.updateStatus(InstanceStatus.Connecting, 'Reconnecting')
		})

		this.resubscribeAttempts = 0
		this.startPlaybackSubscription(wsClient)

		this.getLibrary().catch((error) => {
			this.log('error', 'Error getting library: ' + errorMessage(error))
		})
	}

	startPlaybackSubscription(wsClient) {
		const startedAt = Date.now()
		this.runPlaybackSubscription(wsClient).then(
			() => {
				if (this.wsClient !== wsClient) return
				this.log('warn', 'Playback subscription completed, resubscribing')
				this.updateStatus(InstanceStatus.Connecting, 'Playback updates stopped, resubscribing')
				this.scheduleResubscribe(wsClient, Date.now() - startedAt)
			},
			(error) => {
				if (this.wsClient !== wsClient) return
				this.log('error', 'Playback subscription ended: ' + errorMessage(error))
				this.updateStatus(InstanceStatus.ConnectionFailure, 'Playback subscription failed')
				this.scheduleRestart(wsClient)
			},
		)
	}

	// Subscribe again after the server ends the subscription, backing off if it keeps ending it quickly
	scheduleResubscribe(wsClient, lifetimeMs) {
		if (lifetimeMs >= restartDelayMs) this.resubscribeAttempts = 0
		const delay = Math.min(resubscribeDelayMs * 2 ** this.resubscribeAttempts, restartDelayMs)
		this.resubscribeAttempts++
		this.restartPending = true
		clearTimeout(this.restartTimer)
		this.restartTimer = setTimeout(() => {
			if (this.wsClient !== wsClient) return
			this.restartPending = false
			this.startPlaybackSubscription(wsClient)
		}, delay)
	}

	// Start over after a fatal subscription error (for example a revoked key) instead of staying dead
	scheduleRestart(wsClient) {
		this.restartPending = true
		clearTimeout(this.restartTimer)
		this.restartTimer = setTimeout(() => {
			if (this.wsClient !== wsClient) return
			this.log('info', 'Restarting connection')
			this.init(this.config, false, this.secrets).catch((error) => {
				this.log('error', 'Restart failed: ' + errorMessage(error))
			})
		}, restartDelayMs)
	}

	teardown() {
		clearTimeout(this.restartTimer)
		clearTimeout(this.pongTimer)
		this.stopProgressTimer()
		this.wsConnected = false
		this.restartPending = false
		if (this.wsClient) {
			const wsClient = this.wsClient
			this.wsClient = null
			// End the subscription first; otherwise a client waiting to retry still opens one more socket
			// (graphql-ws only checks for open subscriptions after its retry wait), and dispose() closes it later
			const playbackIterator = this.playbackIterator
			this.playbackIterator = null
			Promise.resolve(playbackIterator?.return?.()).catch(() => {})
			// dispose() waits for a pending connection attempt and rejects if that attempt fails
			Promise.resolve(wsClient.dispose()).catch((error) => {
				this.log('debug', 'WebSocket dispose: ' + errorMessage(error))
			})
		}
		this.client = null
	}

	// When module gets deleted
	async destroy() {
		this.log('debug', 'destroy')
		this.initGeneration++
		this.teardown()
	}

	async configUpdated(config, secrets) {
		secrets = secrets ?? {}
		const apiKeyChanged = secrets.api_key !== this.secrets.api_key
		if (apiKeyChanged || config.zone_id !== this.config.zone_id) {
			this.playlists = []
			this.schedules = []
			this.announcements = []
			this.supportsAnnouncements = false
			this.resetPlaybackState()
			await this.init(config, false, secrets)
		} else {
			this.config = config
			this.secrets = secrets
			// Saving again refreshes the zone dropdown and the library without disturbing a working connection
			if (this.client) {
				// With no zone there is no working connection to protect, so report a failed zone list
				const zonesLoaded = await this.getZones({ setStatus: !this.config.zone_id })
				if (this.config.zone_id) {
					await this.getLibrary()
				} else if (zonesLoaded) {
					// Replace an earlier "check the API key" now that the zones have loaded
					this.updateStatus(InstanceStatus.BadConfig, 'Zone ID not set. Pick a zone in the connection config.')
				}
			}
		}
	}

	// Return config fields for web config
	getConfigFields() {
		return [
			{
				type: 'static-text',
				id: 'info',
				label: 'Configuration Information',
				width: 12,
				value: [
					'This module requires an API key from Soundtrack Your Brand; see the module help for how to request one.',
					'Enter your API key below and save the configuration, leaving Zone ID blank.',
					'The Zone ID dropdown then lists the zones available to the API key. Pick one and save again.',
				].join(' '),
			},
			{
				type: 'secret-text',
				id: 'api_key',
				label: 'API Key',
				width: 12,
			},
			{
				type: 'dropdown',
				id: 'zone_id',
				label: 'Zone ID',
				width: 12,
				allowCustom: true,
				choices: this.zones,
				default: '',
				tooltip: 'Select the zone (save config with a valid API key to populate this list)',
			},
		]
	}

	// Run a GraphQL request, failing clearly when the module is not configured
	async request(query) {
		if (!this.client) {
			throw new Error('Not connected: set an API key in the connection config')
		}
		const res = await this.client.request(query)
		this.log('debug', JSON.stringify(res))
		return res
	}

	mmssFromSeconds(seconds) {
		let minutes = Math.floor(seconds / 60)
		let remainingSeconds = seconds % 60
		return `${minutes}:${remainingSeconds < 10 ? '0' : ''}${remainingSeconds}`
	}

	hhmmssFromSeconds(seconds) {
		let hours = Math.floor(seconds / 3600)
		let remainingMinutes = Math.floor((seconds % 3600) / 60)
		let remainingSeconds = seconds % 60
		return `${hours}:${remainingMinutes < 10 ? '0' : ''}${remainingMinutes}:${
			remainingSeconds < 10 ? '0' : ''
		}${remainingSeconds}`
	}

	async getZones({ setStatus = true } = {}) {
		try {
			const res = await this.request(`
        query {
          me {
            ... on PublicAPIClient {
              accounts(first: 100) {
                edges {
                  node {
                    soundZones(first: 1000) {
                      edges {
                        node {
                          id
                          name
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }`)
			this.zones = []
			for (const account of res?.me?.accounts?.edges ?? []) {
				for (const zone of account?.node?.soundZones?.edges ?? []) {
					this.zones.push({ id: zone.node.id, label: zone.node.name })
				}
			}
			return true
		} catch (error) {
			this.log('error', 'Error getting zones: ' + errorMessage(error))
			if (setStatus) {
				this.updateStatus(InstanceStatus.ConnectionFailure, 'Could not list zones, check the API key')
			}
			return false
		}
	}

	// Reload what an outage kept from loading, including the zone dropdown
	async reloadLibrary(wsClient) {
		if (this.zones.length === 0) await this.getZones({ setStatus: false })
		if (this.wsClient !== wsClient) return
		await this.getLibrary()
	}

	async getLibrary() {
		this.log('debug', 'Getting library')
		let accountID
		try {
			// get account from soundzone
			let res = await this.request(`query { soundZone(id: ${gqlString(this.config.zone_id)}) { account { id } } }`)
			accountID = res?.soundZone?.account?.id
			this.log('debug', 'Account ID: ' + accountID)
			// get library from account
			res = await this.request(
				`query {
          musicLibrary(id: ${gqlString(accountID)}) {
            playlists (first: 1000) {
              edges {
                node {
                  id
                  name
                }
              }
            }
            schedules (first: 1000) {
              edges {
                node {
                  id
                  name
                }
              }
            }
          }
        }`,
			)
			this.playlists = (res?.musicLibrary?.playlists?.edges ?? []).map((edge) => ({
				id: edge.node.id,
				label: edge.node.name,
			}))
			this.schedules = (res?.musicLibrary?.schedules?.edges ?? []).map((edge) => ({
				id: edge.node.id,
				label: edge.node.name,
			}))
			// A reload after an earlier failure clears the warning
			if (this.libraryError) {
				this.libraryError = null
				if (this.wsConnected) this.updateStatus(InstanceStatus.Ok)
			}
		} catch (error) {
			// Keep the previous playlists and schedules (a key or zone change already cleared them)
			this.log('error', 'Error getting library: ' + errorMessage(error))
			// Playback can still work, so warn rather than fail. Only replace an OK status; otherwise the
			// connected handler shows the warning once the connection is up
			this.libraryError = 'Could not load playlists and schedules, check the Zone ID'
			if (this.wsConnected) this.updateStatus(InstanceStatus.UnknownWarning, this.libraryError)
		}

		// A failed query keeps the previous announcements so saved buttons keep working
		if (accountID) {
			try {
				// get account announcements
				const res = await this.request(
					`query {
            getAccountAnnouncements(accountId: ${gqlString(accountID)}) {
              id
              name
            }
          }`,
				)
				this.announcements = (res?.getAccountAnnouncements ?? []).map((announcement) => ({
					id: announcement.id,
					label: announcement.name,
				}))
				this.supportsAnnouncements = true
			} catch (error) {
				this.log('info', 'Announcements not loaded (unsupported account or request failed): ' + errorMessage(error))
			}
		}

		this.updateActions()
		this.updateFeedbacks()
		this.updatePresets()
		this.checkAllFeedbacks()
	}

	async runPlaybackSubscription(wsClient) {
		const playbackSubscription = wsClient.iterate({
			query: `subscription playbackUpdate {
        playbackUpdate(input: {soundZone: ${gqlString(this.config.zone_id)}}) {
          playback {
            soundZone
            state
            volume
            progress {
              progressMs
            }
            playbackMode
            current {
              ${playableFields}
            }
            upcoming {
              ${playableFields}
            }
          }
        }
      }`,
		})
		if (this.wsClient === wsClient) this.playbackIterator = playbackSubscription
		for await (const result of playbackSubscription) {
			if (this.wsClient !== wsClient) break
			if (result?.errors?.length) {
				this.log('error', 'Playback update error: ' + JSON.stringify(result.errors))
			}
			const playback = result?.data?.playbackUpdate?.playback
			if (playback && playback.soundZone === this.config.zone_id) {
				try {
					this.handlePlayback(playback)
				} catch (error) {
					this.log('error', 'Error handling playback update: ' + errorMessage(error))
				}
			}
		}
	}

	// Variables describing a current or upcoming queue item, all cleared when there is none
	trackVariables(prefix, item) {
		const playable = item?.playable
		const source = item?.source
		const durationS = Math.floor((playable?.durationMs ?? 0) / 1000)
		const artists = playable?.artists ?? []
		const vars = {
			start: item?.start,
			id: playable?.id,
			title: playable?.title,
			version: playable?.version,
			duration_s: playable ? durationS : undefined,
			duration_mm_ss: playable ? this.mmssFromSeconds(durationS) : undefined,
			duration_hh_mm_ss: playable ? this.hhmmssFromSeconds(durationS) : undefined,
			explicit: playable?.explicit,
			recognizability: playable?.recognizability,
			album_id: playable?.album?.id,
			album_title: playable?.album?.title,
			artist_ids: playable ? artists.map((artist) => artist.id).join(', ') : undefined,
			artist_names: playable ? artists.map((artist) => artist.name).join(', ') : undefined,
			source_type: source?.__typename,
			schedule_id: undefined,
			schedule_title: undefined,
			schedule_description: undefined,
			playlist_id: undefined,
			playlist_title: undefined,
			playlist_description: undefined,
		}
		if (source?.__typename === 'Playlist') {
			vars.playlist_id = source.id
			vars.playlist_title = source.name
			vars.playlist_description = source.shortDescription
		} else if (source?.__typename === 'ScheduleSource') {
			vars.schedule_id = source.schedule?.id
			vars.schedule_title = source.schedule?.name
			vars.schedule_description = source.schedule?.shortDescription
			vars.playlist_id = source.playlist?.id
			vars.playlist_title = source.playlist?.name
			vars.playlist_description = source.playlist?.shortDescription
		}
		const prefixed = {}
		for (const [key, value] of Object.entries(vars)) {
			prefixed[`${prefix}_${key}`] = value
		}
		return prefixed
	}

	handlePlayback(playback) {
		this.playback = playback
		this.currentTrack = playback.current ?? {}
		this.upcomingTrack = playback.upcoming?.[0] ?? {}

		this.setVariableValues({
			playback_state: playback.state,
			playback_volume: playback.volume,
			playback_mode: playback.playbackMode,
			...this.trackVariables('current_track', playback.current),
			...this.trackVariables('upcoming_track', playback.upcoming?.[0]),
		})

		this.progressS = Math.floor((playback.progress?.progressMs ?? 0) / 1000)
		this.durationS = Math.floor((playback.current?.playable?.durationMs ?? 0) / 1000)
		this.lastUpdate = new Date()
		this.setProgressVars(this.progressS, this.durationS)

		this.stopProgressTimer()
		if (playback.state === 'playing' && playback.current) {
			this.pollTimer = setInterval(this.calculateProgress.bind(this), 1000)
		}

		this.checkAllFeedbacks()
	}

	stopProgressTimer() {
		if (this.pollTimer) {
			clearInterval(this.pollTimer)
			this.pollTimer = null
		}
	}

	calculateProgress() {
		const elapsedS = Math.floor((new Date() - this.lastUpdate) / 1000)
		this.setProgressVars(this.progressS + elapsedS, this.durationS)
	}

	setProgressVars(progressS, durationS) {
		// Clamp so the timer never runs past the end of the track
		const progress = durationS > 0 ? Math.min(Math.max(progressS, 0), durationS) : Math.max(progressS, 0)
		const remaining = Math.max(durationS - progress, 0)
		const percent = durationS > 0 ? Math.floor((progress / durationS) * 100) : 0
		this.setVariableValues({
			playback_progress_s: progress,
			playback_progress_mm_ss: this.mmssFromSeconds(progress),
			playback_progress_hh_mm_ss: this.hhmmssFromSeconds(progress),
			playback_progress_percent: percent,
			playback_remaining_s: remaining,
			playback_remaining_mm_ss: this.mmssFromSeconds(remaining),
			playback_remaining_hh_mm_ss: this.hhmmssFromSeconds(remaining),
			playback_remaining_percent: durationS > 0 ? 100 - percent : 0,
		})
	}

	updateActions() {
		UpdateActions(this)
	}

	updateVariables() {
		UpdateVariables(this)
	}

	updateFeedbacks() {
		UpdateFeedbacks(this)
	}

	updatePresets() {
		UpdatePresets(this)
	}
}

module.exports = SoundtrackInstance
module.exports.ENDPOINTS = ENDPOINTS
module.exports.TIMING = TIMING
