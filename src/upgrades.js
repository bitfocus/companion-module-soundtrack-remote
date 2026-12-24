const { FixupNumericOrVariablesValueToExpressions } = require('@companion-module/base')

module.exports = [
	/*
	 * Place your upgrade scripts here
	 * Remember that once it has been added it cannot be removed!
	 */
	// v2.2.0: move the API key from the plain config into the secrets store
	function (_context, props) {
		const config = props.config
		if (!config || config.api_key === undefined) {
			return { updatedConfig: null, updatedActions: [], updatedFeedbacks: [] }
		}
		const { api_key, ...rest } = config
		return {
			updatedConfig: rest,
			updatedSecrets: { ...(props.secrets ?? {}), api_key },
			updatedActions: [],
			updatedFeedbacks: [],
		}
	},
	// v3.0.0: Volume and Track Index changed from text, which could hold variables, to numbers or expressions
	function (_context, props) {
		const result = { updatedConfig: null, updatedActions: [], updatedFeedbacks: [] }
		const numberOptions = {
			set_volume: 'volume',
			assign_source: 'sourceTrackIndex',
			assign_playlist: 'sourceTrackIndex',
		}
		for (const action of props.actions) {
			const id = numberOptions[action.actionId]
			const option = action.options[id]
			if (!option || option.isExpression || typeof option.value === 'number') continue
			action.options[id] =
				id === 'sourceTrackIndex' && String(option.value ?? '').trim() === ''
					? { isExpression: false, value: 0 }
					: FixupNumericOrVariablesValueToExpressions(option)
			result.updatedActions.push(action)
		}
		return result
	},
]
