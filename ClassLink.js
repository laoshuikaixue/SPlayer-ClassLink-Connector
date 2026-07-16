/**
 * @name ClassLink Connector for SPlayer
 * @version 1.0.3
 * @description 通过 ClassLink 将 SPlayer 的结构化歌词、播放状态与封面同步到 ClassIsland
 * @author laoshuikaixue
 * @id laoshuikaixue.classlink-splayer-connector
 * @type control
 * @apiLevel 4
 * @grant network
 */

const PROTOCOL_VERSION = 1;
const CONNECTOR_VERSION = "1.0.3";
const DEFAULT_PORT = 38973;
const STATE_DEBOUNCE_MS = 30;
const ROUTINE_ANCHOR_INTERVAL_MS = 1000;
const HEARTBEAT_INTERVAL_MS = 10000;
const SEEK_THRESHOLD_MS = 350;
const RETRY_DELAYS_MS = [1000, 2000, 5000, 10000];

const startedAtUnixMs = Date.now();
const instanceId = `${startedAtUnixMs.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

let track = null;
let trackRevision = 0;
let lyrics = {
  status: "none",
  revision: 0,
  source: null,
  format: null,
  platform: null,
  lines: [],
};
let playback = {
  position: 0,
  state: "paused",
  speed: 1,
  lyricOffsetMs: 0,
  sendTimestamp: Date.now(),
};

let stateRevision = 0;
let anchorSequence = 0;
let coverRevision = 0;
let currentCover = null;
let coverLoadGeneration = 0;

let stateDirty = false;
let stateSending = false;
let stateDebounceTimer = null;
let anchorDirty = false;
let anchorSending = false;
let coverDirty = false;
let coverSending = false;
let lastAnchorSentAt = 0;
let connected = false;
let retryAttempt = 0;
let retryTimer = null;
let warnedMissingToken = false;

const trackKeyOf = (value) => (value ? `${value.source}:${value.id}` : null);

const serializeTrack = (value) =>
  value
    ? {
        id: value.id,
        source: value.source,
        title: value.title,
        artists: Array.isArray(value.artists)
          ? value.artists.map((artist) => ({ name: artist.name }))
          : [],
        album: value.album ? { name: value.album.name } : null,
        duration: value.duration || 0,
      }
    : null;

const getPort = () => {
  const value = Number(splayer.getSetting("port"));
  return Number.isInteger(value) && value >= 1024 && value <= 65535 ? value : DEFAULT_PORT;
};

const getToken = () => String(splayer.getSetting("token") || "").trim();

const getBaseUrl = () => `http://127.0.0.1:${getPort()}`;

const correctedPlayback = () => {
  const now = Date.now();
  const delay = Math.max(0, now - playback.sendTimestamp);
  const position =
    playback.state === "playing"
      ? playback.position + delay * Math.max(0.1, playback.speed || 1)
      : playback.position;
  return {
    positionMs: Math.max(0, Math.round(position)),
    state: playback.state,
    speed: playback.speed || 1,
    lyricOffsetMs: playback.lyricOffsetMs || 0,
    sentAtUnixMs: now,
  };
};

const requireToken = () => {
  const token = getToken();
  if (token) {
    warnedMissingToken = false;
    return token;
  }
  if (!warnedMissingToken) {
    warnedMissingToken = true;
    splayer.log.warn("ClassLink 尚未配置连接令牌");
  }
  throw new Error("ClassLink connection token is missing");
};

const request = async (path, options = {}) => {
  const token = requireToken();
  const response = await splayer.request(`${getBaseUrl()}${path}`, {
    method: "POST",
    timeout: 5000,
    responseType: "json",
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
  });
  if (response.status < 200 || response.status >= 300) {
    const detail =
      response.body && typeof response.body === "object"
        ? response.body.message || response.body.error
        : response.body;
    throw new Error(detail || `ClassLink HTTP ${response.status}`);
  }
  return response;
};

const markDisconnected = (error) => {
  if (connected) splayer.log.warn("ClassLink 连接中断：", error?.message || String(error));
  connected = false;
  scheduleRetry();
};

const scheduleRetry = () => {
  if (retryTimer !== null || !getToken()) return;
  const delay = RETRY_DELAYS_MS[Math.min(retryAttempt, RETRY_DELAYS_MS.length - 1)];
  retryAttempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    stateDirty = true;
    void flushState();
  }, delay);
};

const markConnected = () => {
  if (!connected) splayer.log.info("ClassLink 已连接到 ClassIsland");
  connected = true;
  retryAttempt = 0;
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
};

const buildStatePayload = () => ({
  protocolVersion: PROTOCOL_VERSION,
  instanceId,
  startedAtUnixMs,
  appId: "splayer-next",
  appName: "SPlayer-Next",
  connectorName: "ClassLink Connector for SPlayer",
  connectorVersion: CONNECTOR_VERSION,
  appVersion: splayer.appVersion,
  stateRevision,
  trackRevision,
  trackKey: trackKeyOf(track),
  track: serializeTrack(track),
  lyrics,
  playback: correctedPlayback(),
  cover: currentCover
    ? {
        revision: coverRevision,
        hash: currentCover.hash,
        mimeType: currentCover.mimeType,
      }
    : null,
});

const scheduleState = () => {
  stateRevision += 1;
  stateDirty = true;
  if (stateDebounceTimer !== null) return;
  stateDebounceTimer = setTimeout(() => {
    stateDebounceTimer = null;
    void flushState();
  }, STATE_DEBOUNCE_MS);
};

const flushState = async () => {
  if (stateSending || !stateDirty) return;
  stateSending = true;
  let failed = false;
  try {
    while (stateDirty) {
      stateDirty = false;
      const response = await request("/v1/state", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildStatePayload()),
      });
      if (response.body?.coverRequired === true && currentCover) coverDirty = true;
      markConnected();
    }
  } catch (error) {
    failed = true;
    stateDirty = true;
    markDisconnected(error);
  } finally {
    stateSending = false;
    if (stateDirty && !failed) {
      void flushState();
    } else if (!stateDirty) {
      if (coverDirty) void flushCover();
      if (anchorDirty) void flushAnchor();
    }
  }
};

const buildAnchorPayload = () => ({
  protocolVersion: PROTOCOL_VERSION,
  instanceId,
  startedAtUnixMs,
  sequence: anchorSequence,
  trackKey: trackKeyOf(track),
  playback: correctedPlayback(),
});

const scheduleAnchor = (immediate = false) => {
  anchorSequence += 1;
  anchorDirty = true;
  if (immediate || Date.now() - lastAnchorSentAt >= ROUTINE_ANCHOR_INTERVAL_MS) {
    void flushAnchor();
  }
};

const flushAnchor = async () => {
  if (anchorSending || !anchorDirty || stateDirty || stateSending) return;
  anchorSending = true;
  try {
    while (anchorDirty) {
      anchorDirty = false;
      await request("/v1/anchor", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildAnchorPayload()),
      });
      lastAnchorSentAt = Date.now();
      markConnected();
    }
  } catch (error) {
    anchorDirty = true;
    stateDirty = true;
    markDisconnected(error);
  } finally {
    anchorSending = false;
    if (anchorDirty && !stateDirty && !stateSending) void flushAnchor();
  }
};

const buildCoverPath = () => {
  const params = new URLSearchParams({
    protocolVersion: String(PROTOCOL_VERSION),
    instanceId,
    startedAtUnixMs: String(startedAtUnixMs),
    revision: String(coverRevision),
    trackKey: currentCover?.trackKey || "",
    hash: currentCover?.hash || "",
  });
  return `/v1/cover?${params.toString()}`;
};

const flushCover = async () => {
  if (coverSending || !coverDirty || !currentCover || stateDirty || stateSending) return;
  coverSending = true;
  try {
    while (coverDirty && currentCover) {
      coverDirty = false;
      const sendingCover = currentCover;
      await request(buildCoverPath(), {
        headers: { "Content-Type": sendingCover.mimeType },
        body: Buffer.from(sendingCover.data),
      });
      splayer.log.debug("ClassLink 已发送封面：", sendingCover.hash.slice(0, 12));
      markConnected();
      coverDirty = sendingCover !== currentCover;
    }
  } catch (error) {
    coverDirty = true;
    stateDirty = true;
    markDisconnected(error);
  } finally {
    coverSending = false;
    if (coverDirty && !stateDirty && !stateSending) void flushCover();
  }
};

const refreshCover = async () => {
  const generation = ++coverLoadGeneration;
  const expectedTrackKey = trackKeyOf(track);
  if (!track || (!track.cover && !track.coverOriginal)) {
    currentCover = null;
    coverDirty = false;
    scheduleState();
    return;
  }
  try {
    const result = await splayer.media.getCover();
    if (generation !== coverLoadGeneration || expectedTrackKey !== trackKeyOf(track)) return;
    if (!result || `${result.source}:${result.trackId}` !== expectedTrackKey) {
      currentCover = null;
      coverDirty = false;
      scheduleState();
      return;
    }
    if (!result.data || !Number.isFinite(result.data.byteLength) || result.data.byteLength <= 0) {
      throw new Error("SPlayer returned empty cover data");
    }
    if (currentCover?.hash === result.hash && currentCover.trackKey === expectedTrackKey) return;
    coverRevision += 1;
    currentCover = {
      trackKey: expectedTrackKey,
      hash: result.hash,
      mimeType: result.mimeType,
      data: result.data,
    };
    splayer.log.debug(
      "ClassLink 已读取封面：",
      expectedTrackKey,
      result.hash.slice(0, 12),
      `${result.data.byteLength} bytes`,
    );
    coverDirty = true;
    scheduleState();
  } catch (error) {
    if (generation === coverLoadGeneration) {
      splayer.log.debug("ClassLink 读取封面失败：", error?.message || String(error));
    }
  }
};

const updatePlayback = (next) => {
  const previous = correctedPlayback();
  const nextState = next.state || playback.state;
  const nextSpeed = Number(next.speed ?? playback.speed) || 1;
  const nextPosition = Number(next.position ?? playback.position) || 0;
  const nextTimestamp = Number(next.sendTimestamp) || Date.now();
  const discontinuity = Math.abs(nextPosition - previous.positionMs) > SEEK_THRESHOLD_MS;
  const stateChanged = nextState !== playback.state || nextSpeed !== playback.speed;
  playback = {
    position: Math.max(0, nextPosition),
    state: nextState,
    speed: nextSpeed,
    lyricOffsetMs: Number(next.lyricOffsetMs ?? playback.lyricOffsetMs) || 0,
    sendTimestamp: nextTimestamp,
  };
  scheduleAnchor(discontinuity || stateChanged);
};

splayer.register({
  events: ["trackChange", "trackUpdate", "lyricChange", "playStateChange", "positionSync"],
  settings: [
    {
      key: "port",
      type: "number",
      label: "ClassIsland 端口",
      default: DEFAULT_PORT,
      min: 1024,
      max: 65535,
      description: "ClassIsland 的本机监听端口",
    },
    {
      key: "token",
      type: "text",
      label: "连接令牌",
      default: "",
      placeholder: "从 ClassIsland 插件设置页复制",
      description: "仅发送到本机 127.0.0.1，令牌用于拒绝其他本机进程注入内容",
    },
  ],
});

splayer.player.on("trackChange", ({ track: nextTrack, revision }) => {
  track = nextTrack;
  trackRevision = revision || trackRevision + 1;
  currentCover = null;
  coverDirty = false;
  coverLoadGeneration += 1;
  scheduleState();
  void refreshCover();
});

splayer.player.on("trackUpdate", ({ track: nextTrack, revision }) => {
  track = nextTrack;
  trackRevision = revision || trackRevision + 1;
  scheduleState();
  void refreshCover();
});

splayer.player.on("lyricChange", ({ lines, source, status, revision }) => {
  lyrics = {
    status: status || (lines?.length ? "ready" : "none"),
    revision: revision || lyrics.revision + 1,
    source: source?.source || null,
    format: source?.format || null,
    platform: source?.platform || null,
    lines: Array.isArray(lines) ? lines : [],
  };
  scheduleState();
});

splayer.player.on("playStateChange", ({ state, position }) => {
  updatePlayback({ state, position, sendTimestamp: Date.now() });
});

splayer.player.on("positionSync", (next) => updatePlayback(next));

const reconnect = () => {
  connected = false;
  retryAttempt = 0;
  stateDirty = true;
  void flushState();
};

splayer.onSettingChange("port", reconnect);
splayer.onSettingChange("token", reconnect);

setInterval(() => {
  if (!getToken()) return;
  if (playback.state === "playing") {
    scheduleAnchor(false);
    return;
  }
  void request("/v1/heartbeat", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      protocolVersion: PROTOCOL_VERSION,
      instanceId,
      startedAtUnixMs,
      trackKey: trackKeyOf(track),
    }),
  })
    .then(markConnected)
    .catch(markDisconnected);
}, HEARTBEAT_INTERVAL_MS);
