const { gqlString } = require('./util')

// A dropdown listing items from the library. Companion refuses an action whose saved value isn't an allowed
// choice, so accept other IDs too: the list is empty until the library loads, or if an outage kept it from loading
function libraryDropdown(id, label, choices, tooltip) {
	return {
		id,
		type: 'dropdown',
		label,
		choices,
		default: choices[0]?.id ?? '',
		allowCustom: true,
		regex: '/\\S/',
		tooltip,
	}
}

module.exports = function (self) {
	const zone = () => gqlString(self.config.zone_id)

	async function assignSource(source, immediate, trackIndex) {
		const index = trackIndex === undefined ? '' : `, sourceTrackIndex: ${trackIndex}`
		await self.request(
			`mutation { soundZoneAssignSource(input: {soundZones: [${zone()}], source: ${gqlString(source)}, immediate: ${!!immediate}${index}}) {soundZones} }`,
		)
	}

	async function queueTracks(trackId, immediate) {
		await self.request(
			`mutation { soundZoneQueueTracks(input: {soundZone: ${zone()}, tracks: [${gqlString(trackId)}], immediate: ${!!immediate}}) {status} }`,
		)
	}

	const trackIndexOptions = (label, tooltip) => [
		{
			id: 'setTrackIndex',
			type: 'checkbox',
			label,
			tooltip,
			default: false,
			disableAutoExpression: true,
		},
		{
			id: 'sourceTrackIndex',
			type: 'number',
			label: 'Track Index',
			tooltip: 'The index of the track to start playing from',
			default: 0,
			min: 0,
			max: 100000,
			clampValues: true,
			asInteger: true,
			isVisibleExpression: '$(options:setTrackIndex)',
		},
	]

	const trackIndex = (event) => (event.options.setTrackIndex ? Number(event.options.sourceTrackIndex) : undefined)

	let actions = {
		play: {
			name: 'Play',
			description: 'Resume the current track in this zone.',
			options: [],
			callback: async () => {
				await self.request(`mutation { play(input: {soundZone: ${zone()}}) {status} }`)
			},
		},
		pause: {
			name: 'Pause',
			description: 'Pause the current track in this zone.',
			options: [],
			callback: async () => {
				await self.request(`mutation { pause(input: {soundZone: ${zone()}}) {status} }`)
			},
		},
		skip: {
			name: 'Skip Track',
			description: 'Skip the current track in this zone.',
			options: [],
			callback: async () => {
				await self.request(`mutation { skipTrack(input: {soundZone: ${zone()}}) {status} }`)
			},
		},
		set_volume: {
			name: 'Set Volume',
			description: 'Set the volume of this zone.',
			options: [
				{
					type: 'number',
					id: 'volume',
					label: 'Volume',
					default: 10,
					min: 0,
					max: 16,
					range: true,
					clampValues: true,
					asInteger: true,
					tooltip: 'Volume level from 0 to 16',
				},
			],
			callback: async (event) => {
				const volume = Number(event.options.volume)
				await self.request(`mutation { setVolume(input: {soundZone: ${zone()}, volume: ${volume}}) {status} }`)
			},
		},
		assign_source: {
			name: 'Assign source by ID',
			description: 'Assign a source (schedule, playlist, or station) to this zone',
			options: [
				{
					type: 'textinput',
					id: 'source',
					label: 'Source ID (schedule, playlist, or station)',
					minLength: 1,
					useVariables: true,
				},
				{
					id: 'immediate',
					type: 'checkbox',
					label: 'Play Immediately',
					tooltip: 'Play the source immediately instead of after the current track finishes',
					default: false,
				},
				...trackIndexOptions(
					'Set Track Index? (playlists only)',
					'Enable setting track index. (Only works for playlists)',
				),
			],
			callback: async (event) => {
				await assignSource(event.options.source.trim(), event.options.immediate, trackIndex(event))
			},
		},
		assign_playlist: {
			name: 'Assign Playlist',
			description: 'Assign a playlist to this zone',
			options: [
				libraryDropdown('playlist', 'Playlist', self.playlists, 'The playlist to assign to this zone'),
				{
					id: 'immediate',
					type: 'checkbox',
					label: 'Play Immediately',
					tooltip: 'Play the playlist immediately instead of after the current track finishes',
					default: false,
				},
				...trackIndexOptions('Set Track Index?', 'Enable setting track index.'),
			],
			callback: async (event) => {
				await assignSource(event.options.playlist, event.options.immediate, trackIndex(event))
			},
		},
		assign_schedule: {
			name: 'Assign Schedule',
			description: 'Assign a schedule to this zone',
			options: [
				libraryDropdown('schedule', 'Schedule', self.schedules, 'The schedule to assign to this zone'),
				{
					id: 'immediate',
					type: 'checkbox',
					label: 'Play Immediately',
					tooltip: 'Play the schedule immediately instead of after the current track finishes',
					default: false,
				},
			],
			callback: async (event) => {
				await assignSource(event.options.schedule, event.options.immediate)
			},
		},
		play_track: {
			name: 'Play/Queue Track',
			description: 'Play/Queue a track in this zone by ID',
			options: [
				{
					id: 'track',
					type: 'textinput',
					label: 'Track ID',
					minLength: 1,
					tooltip: 'The track to play in this zone',
					useVariables: true,
				},
				{
					id: 'immediate',
					type: 'checkbox',
					label: 'Play Immediately',
					tooltip: 'Play the track immediately instead of after the current track finishes',
					default: false,
				},
			],
			callback: async (event) => {
				await queueTracks(event.options.track.trim(), event.options.immediate)
			},
		},
		// Always defined so saved buttons resolve before the library has loaded
		play_announcement: {
			name: 'Play/Queue Announcement',
			description: 'Play/Queue an announcement in this zone',
			options: [
				libraryDropdown('announcement', 'Announcement', self.announcements, 'The announcement to play in this zone'),
				{
					id: 'immediate',
					type: 'checkbox',
					label: 'Play Immediately',
					tooltip: 'Play the announcement immediately instead of after the current track finishes',
					default: false,
				},
			],
			callback: async (event) => {
				if (!self.supportsAnnouncements) {
					throw new Error('Announcements are not available for this account')
				}
				await queueTracks(event.options.announcement, event.options.immediate)
			},
		},
	}
	self.setActionDefinitions(actions)
}
