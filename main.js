const {
  InstanceBase,
  runEntrypoint,
  InstanceStatus,
} = require("@companion-module/base");
const { GraphQLClient } = require("graphql-request");
const WebSocket = require("ws");
const { createClient, SubscribePayload } = require("graphql-ws");
const UpgradeScripts = require("./upgrades");
const UpdateActions = require("./actions");
const UpdateVariables = require("./variables");
const UpdateFeedbacks = require("./feedbacks");

const soundtrackHTTPURL = "https://api.soundtrackyourbrand.com/v2";
const soundtrackWSURL =
  "wss://api.soundtrackyourbrand.com/v2/graphql-transport-ws";

class SoundtrackInstance extends InstanceBase {
  constructor(internal) {
    super(internal);
    this.wsClient = null;
    this.client = null;
    this.pollTimer = null;
    this.zones = [];
    this.playlists = [];
    this.schedules = [];
    this.playback = {};
    this.currentTrack = {};
    this.upcomingTrack = {};
    this.progressS = 0;
    this.durationS = 0;
    this.lastUpdate = new Date();
    this.supportsAnnouncements = false;
  }

  async init(config) {
    this.config = config;

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
    }

    if (this.client) {
      this.client = null;
    }

    if (this.wsClient) {
      this.wsClient.dispose();
      this.wsClient = null;
    }

    if (this.config.api_key && this.config.api_key !== "") {
      // Setup HTTP GraphQL client for mutations
      this.client = new GraphQLClient(soundtrackHTTPURL, {
        headers: { authorization: `Basic ${this.config.api_key}` },
      });
      this.log("debug", "client created");

      // Setup WebSocket client for subscriptions
      this.wsClient = createClient({
        url: soundtrackWSURL,
        webSocketImpl: WebSocket,
        connectionParams: {
          Authorization: `Basic ${this.config.api_key}`,
        },
      });

      if (this.config.zone_id && this.config.zone_id !== "") {
        this.wsClient.on("connected", () => {
          this.log("debug", "WebSocket connected");
          this.updateStatus(InstanceStatus.Ok);
        });

        this.wsClient.on("error", (error) => {
          this.log("error", JSON.stringify(error));
          this.updateStatus(
            InstanceStatus.ConnectionFailure,
            "Error with WebSocket connection"
          );
        });

        this.wsClient.on("closed", (error) => {
          this.log("debug", "WebSocket connection closed");
          this.updateStatus(
            InstanceStatus.ConnectionFailure,
            "WebSocket connection closed"
          );
        });

        // Subscribe to playback updates
        try {
          (async () => {
            const playbackSubscription = this.wsClient.iterate({
              query: `subscription playbackUpdate {
                playbackUpdate(
                  input: {soundZone: "${this.config.zone_id}"}
                ) {
                  playback {
                  soundZone
                    state
                    volume
                    progress {
                      progressMs
                    }
                    playbackMode
                    current {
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
                        ... on Playlist {
                          __typename
                          id
                          name
                          shortDescription
                        }
                        ... on ManuallyQueued {
                          __typename
                        }
                        ... on ScheduleSource {
                          __typename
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
                      }
                    }
                    upcoming {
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
                        ... on Playlist {
                          __typename
                          id
                          name
                          shortDescription
                        }
                        ... on ManuallyQueued {
                          __typename
                        }
                        ... on ScheduleSource {
                          __typename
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
                      }
                    }
                  }
                }
              }`,
            });
            for await (const result of playbackSubscription) {
              this.log("debug", JSON.stringify(result));
              const playback = result?.data?.playbackUpdate?.playback;
              if (playback && playback.soundZone === this.config.zone_id) {
                try {
                  this.handlePlaybackUpdate(playback);
                } catch (error) {
                  this.log(
                    "error",
                    "Error handling playback update: " +
                      (error?.stack || error)
                  );
                }
              }
            }
          })().catch((error) => {
            this.log(
              "error",
              "Playback subscription ended with error: " +
                (error?.message || JSON.stringify(error))
            );
            this.updateStatus(
              InstanceStatus.ConnectionFailure,
              "Playback subscription failed"
            );
          });
        } catch (error) {
          this.log("error", "Error with playback subscription: " + error);
        }
        this.getLibrary(); // also updates actions and feedbacks
        this.updateVariables(); // export variables
        this.updateStatus(InstanceStatus.Ok);
      } else {
        this.updateStatus(
          InstanceStatus.BadConfig,
          "Zone ID not set. Save config with a valid API key to populate list of zones."
        );
        // get all zones for API key
        try {
          let res = await this.client.request(`
            query {
              me {
                ... on PublicAPIClient {
                  accounts(first: 1) {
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
            }`);
          this.zones = [];
          for (
            let i = 0;
            i < res.me.accounts.edges[0].node.soundZones.edges.length;
            i++
          ) {
            this.zones.push({
              id: res.me.accounts.edges[0].node.soundZones.edges[i].node.id,
              label:
                res.me.accounts.edges[0].node.soundZones.edges[i].node.name,
            });
          }
        } catch (error) {
          this.log("error", "Error getting zones: " + error);
          this.zones = [];
        }
      }
    } else {
      this.updateStatus(InstanceStatus.BadConfig, "API Key not set");
    }
  }
  // When module gets deleted
  async destroy() {
    this.log("debug", "destroy");
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
    }
    if (this.wsClient) {
      this.wsClient.dispose();
      this.wsClient = null;
    }
    if (this.client) {
      this.client = null;
    }
  }

  async configUpdated(config) {
    if (config.api_key !== this.config.api_key) {
      // API key has changed, clear zone ID
      config.zone_id = "";
    }
    if (
      config.api_key !== this.config.api_key ||
      config.zone_id !== this.config.zone_id
    ) {
      // Reinitialize the module
      this.playlists = [];
      this.schedules = [];
      this.playback = {};
      this.currentTrack = {};
      this.upcomingTrack = {};
      this.progressS = 0;
      this.durationS = 0;
      this.lastUpdate = new Date();
      try {
        await this.init(config);
      } catch (error) {
        this.log("error", "Error re-initialising: " + error);
      }
    } else {
      this.config = config;
    }
  }

  // Return config fields for web config
  getConfigFields() {
    return [
      {
        type: "static-text",
        id: "info",
        label: "Configuration Information",
        width: 12,
        value: `This module requires an API key from Soundtrack Your Brand. You can find your API key in the Soundtrack Your Brand web interface under Settings > API Keys.
        
        Enter your API key below and save the configuration, leaving Zone ID blank.
        This module will then automatically populate the Zone ID dropdown with the zones available to the API key.`,
      },
      {
        type: "textinput",
        id: "api_key",
        label: "API Key",
        width: 12,
      },
      {
        type: "dropdown",
        id: "zone_id",
        label: "Zone ID",
        width: 12,
        allowCustom: true,
        choices: this.zones.length ? this.zones : [],
        default: "",
        tooltip:
          "Select the zone (save config with a valid API key to populate this list)",
      },
    ];
  }

  // Turn a track entry ("current" or "upcoming[0]") into variable values.
  // Every field may be null (zone offline, announcement playing, etc.).
  trackVariables(prefix, track) {
    const v = {};
    const playable = track?.playable ?? {};
    const source = track?.source ?? {};
    const durationS =
      typeof playable.durationMs === "number"
        ? Math.floor(playable.durationMs / 1000)
        : undefined;
    const artists = Array.isArray(playable.artists) ? playable.artists : [];
    v[`${prefix}_start`] = track?.start ?? undefined;
    v[`${prefix}_id`] = playable.id ?? undefined;
    v[`${prefix}_title`] = playable.title ?? undefined;
    v[`${prefix}_version`] = playable.version ?? undefined;
    v[`${prefix}_duration_s`] = durationS;
    v[`${prefix}_duration_mm_ss`] =
      durationS !== undefined ? this.mmssFromSeconds(durationS) : undefined;
    v[`${prefix}_duration_hh_mm_ss`] =
      durationS !== undefined ? this.hhmmssFromSeconds(durationS) : undefined;
    v[`${prefix}_explicit`] = playable.explicit ?? undefined;
    v[`${prefix}_recognizability`] = playable.recognizability ?? undefined;
    v[`${prefix}_album_id`] = playable.album?.id ?? undefined;
    v[`${prefix}_album_title`] = playable.album?.title ?? undefined;
    v[`${prefix}_artist_ids`] = track
      ? artists.map((a) => a?.id).join(", ")
      : undefined;
    v[`${prefix}_artist_names`] = track
      ? artists.map((a) => a?.name).join(", ")
      : undefined;
    v[`${prefix}_source_type`] = source.__typename ?? undefined;
    v[`${prefix}_schedule_id`] = undefined;
    v[`${prefix}_schedule_title`] = undefined;
    v[`${prefix}_schedule_description`] = undefined;
    v[`${prefix}_playlist_id`] = undefined;
    v[`${prefix}_playlist_title`] = undefined;
    v[`${prefix}_playlist_description`] = undefined;
    if (source.__typename === "Playlist") {
      v[`${prefix}_playlist_id`] = source.id;
      v[`${prefix}_playlist_title`] = source.name;
      v[`${prefix}_playlist_description`] = source.shortDescription;
    } else if (source.__typename === "ScheduleSource") {
      v[`${prefix}_schedule_id`] = source.schedule?.id;
      v[`${prefix}_schedule_title`] = source.schedule?.name;
      v[`${prefix}_schedule_description`] = source.schedule?.shortDescription;
      v[`${prefix}_playlist_id`] = source.playlist?.id;
      v[`${prefix}_playlist_title`] = source.playlist?.name;
      v[`${prefix}_playlist_description`] = source.playlist?.shortDescription;
    }
    return v;
  }

  handlePlaybackUpdate(playback) {
    const progressMs = playback.progress?.progressMs;
    const progressS =
      typeof progressMs === "number" ? Math.floor(progressMs / 1000) : 0;
    const current = playback.current ?? null;
    const upcoming = Array.isArray(playback.upcoming)
      ? playback.upcoming[0] ?? null
      : null;
    const durationMs = current?.playable?.durationMs;
    const durationS =
      typeof durationMs === "number" ? Math.floor(durationMs / 1000) : 0;

    let variableVals = {
      playback_state: playback.state,
      playback_volume: playback.volume ?? undefined,
      playback_progress_s: progressS,
      playback_progress_mm_ss: this.mmssFromSeconds(progressS),
      playback_progress_hh_mm_ss: this.hhmmssFromSeconds(progressS),
      playback_mode: playback.playbackMode,
    };

    this.playback = playback;
    this.currentTrack = current ?? {};
    this.upcomingTrack = upcoming ?? {};

    if (playback.state === "playing" && current) {
      this.log("debug", "Playing, Setting progress interval");
      this.progressS = progressS;
      this.durationS = durationS;
      this.lastUpdate = new Date();
      if (this.pollTimer) clearInterval(this.pollTimer);
      this.pollTimer = setInterval(this.calculateProgress.bind(this), 1000);
    } else {
      this.log("debug", "Not playing, Clearing progress interval");
      if (this.pollTimer) clearInterval(this.pollTimer);
      this.pollTimer = null;
      if (current) this.setProgressVars(progressS, durationS);
    }

    Object.assign(
      variableVals,
      this.trackVariables("current_track", current),
      this.trackVariables("upcoming_track", upcoming)
    );

    this.log("debug", "Setting variables: \n" + JSON.stringify(variableVals));
    this.setVariableValues(variableVals);
    this.checkFeedbacks();
  }

  mmssFromSeconds(seconds) {
    let minutes = Math.floor(seconds / 60);
    let remainingSeconds = seconds % 60;
    return `${minutes}:${remainingSeconds < 10 ? "0" : ""}${remainingSeconds}`;
  }

  hhmmssFromSeconds(seconds) {
    let hours = Math.floor(seconds / 3600);
    let remainingMinutes = Math.floor((seconds % 3600) / 60);
    let remainingSeconds = seconds % 60;
    return `${hours}:${remainingMinutes < 10 ? "0" : ""}${remainingMinutes}:${
      remainingSeconds < 10 ? "0" : ""
    }${remainingSeconds}`;
  }

  async getLibrary() {
    this.log("debug", "Getting library");
    if (this.client) {
      // get account from soundzone
      let accountID = null;
      let res;
      try {
        res = await this.client.request(
          `query { soundZone(id: "${this.config.zone_id}") { account { id } } }`
        );
        accountID = res.soundZone.account.id;
        this.log("debug", "Account ID: " + accountID);
        // get library from account
        res = await this.client.request(
          `query { 
            musicLibrary(id: "${accountID}") {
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
          }`
        );
        this.log("debug", JSON.stringify(res));
        this.playlists = [];
        for (let i = 0; i < res.musicLibrary.playlists.edges.length; i++) {
          this.playlists.push({
            id: res.musicLibrary.playlists.edges[i].node.id,
            label: res.musicLibrary.playlists.edges[i].node.name,
          });
        }
        this.schedules = [];
        for (let i = 0; i < res.musicLibrary.schedules.edges.length; i++) {
          this.schedules.push({
            id: res.musicLibrary.schedules.edges[i].node.id,
            label: res.musicLibrary.schedules.edges[i].node.name,
          });
        }
      } catch (error) {
        this.log("error", "Error getting library: " + error);
        this.playlists = [];
        this.schedules = [];
      }

      if (accountID) try {
        // get account announcements
        res = await this.client.request(
          `query { 
            getAccountAnnouncements(accountId: "${accountID}") {
              id
              name
            }
          }`
        );
        this.log("debug", JSON.stringify(res));
        this.announcements = [];
        for (let i = 0; i < res.getAccountAnnouncements.length; i++) {
          this.announcements.push({
            id: res.getAccountAnnouncements[i].id,
            label: res.getAccountAnnouncements[i].name,
          });
        }
        this.supportsAnnouncements = true;
      } catch (error) {
        this.log("debug", "Account does not support announcements");
      }
      this.updateActions();
      this.updateFeedbacks();
    }
  }

  async calculateProgress() {
    this.log("debug", "Calculating progress");
    this.log(
      "debug",
      "Last Progress: " +
        this.progressS +
        " / " +
        this.durationS +
        " seconds at " +
        this.lastUpdate
    );
    // get UTC date/time
    let now = new Date();
    this.log("debug", "Now: " + now);
    // calculate progress
    let currentProgressS =
      this.progressS + Math.floor((now - this.lastUpdate) / 1000);
    this.log(
      "debug",
      "Progress: " + currentProgressS + " / " + this.durationS + " seconds"
    );
    // set variables
    this.setProgressVars(currentProgressS, this.durationS);
  }

  async setProgressVars(progressS, durationS) {
    let variableVals = {};
    variableVals["playback_progress_s"] = progressS;
    variableVals["playback_progress_mm_ss"] = this.mmssFromSeconds(progressS);
    variableVals["playback_progress_hh_mm_ss"] =
      this.hhmmssFromSeconds(progressS);
    const pct = durationS > 0 ? Math.floor((progressS / durationS) * 100) : 0;
    variableVals["playback_progress_percent"] = pct;
    const remaining = Math.max(0, durationS - progressS);
    variableVals["playback_remaining_s"] = remaining;
    variableVals["playback_remaining_mm_ss"] = this.mmssFromSeconds(remaining);
    variableVals["playback_remaining_hh_mm_ss"] = this.hhmmssFromSeconds(remaining);
    variableVals["playback_remaining_percent"] = 100 - pct;
    this.log("debug", "Setting variables: \n" + JSON.stringify(variableVals));
    this.setVariableValues(variableVals);
  }

  updateActions() {
    UpdateActions(this);
  }

  updateVariables() {
    UpdateVariables(this);
  }

  updateFeedbacks() {
    UpdateFeedbacks(this);
  }
}

runEntrypoint(SoundtrackInstance, UpgradeScripts);
