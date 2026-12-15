import type {
  AdminUserDto,
  ChallengeRunnerDto,
  ChallengeRunnerInput,
  CreateSubGrantRequest,
  CurrentVoteDto,
  DeathCounterDto,
  EligibleGameDto,
  AssignEventSubReviewRequest,
  ChatAnnouncementResultDto,
  ChatStatusDto,
  EventSubReviewItemDto,
  EventSubReviewResultDto,
  EventSubStatusDto,
  EventSubSyncResultDto,
  GameDto,
  GameTablePreferencesDto,
  GameTablePreferencesResponseDto,
  GamesPageDataDto,
  GameProgressDto,
  MySubPicksDto,
  RoleDto,
  SubEntryDto,
  SubGrantDto,
  SubDrawDto,
  SubDrawDueDto,
  SubDrawHistoryDto,
  SubPickStatsDto,
  SubPickAuditDto,
  SubPickSettingsDto,
  SubPicksSummaryDto,
  TwitchUserLookupDto,
  UpdateSubGrantRequest,
  UpdateSubPickSettingsRequest,
  UserProfileDto,
  SubWheelDto,
  VoteRoundDto
} from "@ps2-challenge/shared";
import { subDrawDueErrorCode } from "@ps2-challenge/shared";

export type SerialNumberDto = {
  serialId: number;
  gameId: number;
  serialNumber: string;
  region?: string | null;
  notes?: string | null;
};

export type CoverRefreshResult = {
  message?: string;
  total: number;
  updated: number;
  skipped: number;
  errors: number;
};

export type CoverRefreshProgress = CoverRefreshResult & {
  status: "starting" | "checking" | "updated" | "skipped" | "error" | "completed";
  processed: number;
  currentGameId?: number;
  currentGameTitle?: string;
  error?: string;
};

export type HowLongToBeatRefreshResult = {
  message?: string;
  total: number;
  updated: number;
  unchanged: number;
  notFound: number;
  errors: number;
};

export type ChallengeRunnerLogoRefreshResult = {
  message?: string;
  total: number;
  updated: number;
  unchanged: number;
  errors: number;
};

export type HowLongToBeatRefreshProgress = HowLongToBeatRefreshResult & {
  status: "starting" | "searching" | "updated" | "unchanged" | "notFound" | "error" | "completed";
  processed: number;
  currentGameId?: number;
  currentGameTitle?: string;
  error?: string;
};

export type TwitchStreamStatsDto = {
  channelLogin: string;
  rangeStart: string;
  rangeEnd: string;
  rangeWeeks: number;
  totalStreamSeconds: number;
  averageWeeklyStreamSeconds: number;
  vodCount: number;
};

export type TwitchStreamSyncResult = {
  message?: string;
  channelLogin: string;
  checked: number;
  upserted: number;
  skipped: number;
};

type NdjsonStreamEvent<TProgress, TResult> =
  | ({ type: "progress" } & TProgress)
  | ({ type: "complete" } & TResult)
  | { type: "error"; message: string };

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  const response = await fetch(url, {
    ...init,
    credentials: "include",
    headers
  });

  if (!response.ok) {
    throw await apiError(response);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

async function requestOrNullWhenMissing<T>(url: string): Promise<T | null> {
  const response = await fetch(url, { credentials: "include" });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw await apiError(response);
  }
  return (await response.json()) as T;
}

function statusMessage(status: number) {
  if (status === 401) return "Unauthorized";
  if (status === 403) return "Forbidden";
  return `HTTP ${status}`;
}

export const api = {
  authUser: () => request<UserProfileDto>("/api/auth/user"),
  user: () => request<UserProfileDto>("/api/user"),
  regenerateApiKey: () => request<{ apiKey: string }>("/api/user/api-key", { method: "POST", body: "{}" }),
  gameTablePreferences: () => request<GameTablePreferencesResponseDto>("/api/user/preferences/game-table-columns"),
  updateGameTablePreferences: (preferences: GameTablePreferencesDto) =>
    request<GameTablePreferencesResponseDto>("/api/user/preferences/game-table-columns", {
      method: "PUT",
      body: JSON.stringify(preferences)
    }),
  games: (title?: string) => request<GameDto[]>(gamesUrl(title)),
  gamesPageData: () => request<GamesPageDataDto>("/api/games/page-data"),
  game: (id: number) => request<GameDto>(`/api/games/${id}`),
  createGame: (game: Partial<GameDto>) => request<GameDto>("/api/games", { method: "POST", body: JSON.stringify(game) }),
  updateGame: (id: number, game: Partial<GameDto>) => request<GameDto>(`/api/games/${id}`, { method: "PUT", body: JSON.stringify(game) }),
  deleteGame: (id: number) => request<{ message: string }>(`/api/games/${id}`, { method: "DELETE" }),
  ownershipTypes: () => request<Array<{ typeOwned: string }>>("/api/games/ownership-types"),
  updateExclusion: (id: number, exclude: boolean, reason?: string) =>
    request<{ message: string }>(`/api/games/${id}/exclusion`, { method: "PUT", body: JSON.stringify({ isExcluded: exclude, reason }) }),
  updateOwnership: (id: number, ownPhysicalCopy: boolean, typeOwned: string) =>
    request<{ message: string }>(`/api/games/${id}/ownership`, { method: "PUT", body: JSON.stringify({ ownPhysicalCopy, typeOwned }) }),
  progress: () => request<GameProgressDto[]>("/api/games/progress"),
  currentDeathCounter: () => requestOrNullWhenMissing<DeathCounterDto>("/api/games/progress/current/deaths"),
  twitchStreamStats: () => request<TwitchStreamStatsDto>("/api/twitch/stream-stats"),
  updateProgress: (payload: Record<string, unknown>) => request("/api/games/progress", { method: "POST", body: JSON.stringify(payload) }),
  ownedTypes: () => request<Record<string, string>>("/api/games/owned-types"),
  serialNumbers: (id: number) => request<SerialNumberDto[]>(`/api/games/${id}/serial-numbers`),
  addSerialNumber: (payload: { title: string; serialNumber: string; region?: string | null; notes?: string | null }) =>
    request<SerialNumberDto & { gameTitle: string; message: string }>("/api/games/serial-numbers", { method: "POST", body: JSON.stringify(payload) }),
  deleteSerialNumber: (gameId: number, serialId: number) =>
    request<{ message: string }>(`/api/games/${gameId}/serial-numbers/${serialId}`, { method: "DELETE" }),
  alternateTitles: (id: number) => request<Array<{ alternateTitleId: number; gameId: number; title: string; notes?: string | null }>>(`/api/games/${id}/alternate-titles`),
  addAlternateTitle: (id: number, payload: { title: string; notes?: string | null }) =>
    request<{ alternateTitleId: number; gameId: number; title: string; notes?: string | null; message: string }>(`/api/games/${id}/alternate-titles`, { method: "POST", body: JSON.stringify(payload) }),
  deleteAlternateTitle: (gameId: number, alternateTitleId: number) =>
    request<{ message: string }>(`/api/games/${gameId}/alternate-titles/${alternateTitleId}`, { method: "DELETE" }),
  votesHistory: () => request<VoteRoundDto[]>("/api/votes/history"),
  currentVotes: () => request<CurrentVoteDto[]>("/api/votes/current"),
  setCurrentVotes: (votes: CurrentVoteDto[]) => request<{ inserted: number; updated: number }>("/api/votes/current", { method: "POST", body: JSON.stringify(votes) }),
  removeCurrentVote: (title: string) => request<{ message: string }>(`/api/votes/current/${encodeURIComponent(title)}`, { method: "DELETE" }),
  archiveVotes: (notes?: string | null, manualPositions?: Record<number, number>, overrideSubDraw?: boolean) =>
    request<{ message: string; round: number; archivedCount: number }>("/api/votes/archive", {
      method: "POST",
      body: JSON.stringify({ notes, manualPositions, ...(overrideSubDraw ? { overrideSubDraw } : {}) })
    }),
  fillRandomVotes: (count: number) => request<{ message: string; addedGames: CurrentVoteDto[] }>("/api/votes/current/fill-random", { method: "POST", body: JSON.stringify({ count }) }),
  updateVoteByNumber: (gameNumber: number, voteCount: number) =>
    request("/api/votes/current/by-game-number", { method: "PUT", body: JSON.stringify({ gameNumber, voteCount }) }),
  adminUsers: () => request<AdminUserDto[]>("/api/admin/users"),
  roles: () => request<RoleDto[]>("/api/admin/roles"),
  updateRole: (userId: number, roleId: number) => request(`/api/admin/users/${userId}/role`, { method: "PUT", body: JSON.stringify({ roleId }) }),
  subPicksSummary: () => request<SubPicksSummaryDto>("/api/sub-picks/summary"),
  subPickWheel: () => request<SubWheelDto>("/api/sub-picks/wheel"),
  subDrawHistory: () => request<SubDrawHistoryDto[]>("/api/sub-picks/history"),
  subPickStats: () => request<SubPickStatsDto>("/api/sub-picks/stats"),
  openSubDraw: () => request<SubDrawDto>("/api/admin/sub-picks/draws", { method: "POST", body: "{}" }),
  subDrawAction: (drawId: number, action: "shuffle" | "spin" | "respin" | "accept" | "cancel") =>
    request<SubDrawDto>(`/api/admin/sub-picks/draws/${drawId}/${action}`, { method: "POST", body: "{}" }),
  subPickEligibleGames: () => request<EligibleGameDto[]>("/api/sub-picks/eligible-games"),
  mySubPicks: () => request<MySubPicksDto>("/api/sub-picks/me"),
  setMySubPick: (entryId: number, gameId: number | null) =>
    request<SubEntryDto>(`/api/sub-picks/me/entries/${entryId}/pick`, { method: "PUT", body: JSON.stringify({ gameId }) }),
  subPickSettings: () => request<SubPickSettingsDto>("/api/admin/sub-picks/settings"),
  updateSubPickSettings: (settings: UpdateSubPickSettingsRequest) =>
    request<SubPickSettingsDto>("/api/admin/sub-picks/settings", { method: "PUT", body: JSON.stringify(settings) }),
  lookupTwitchUser: (login: string) =>
    request<TwitchUserLookupDto>("/api/admin/sub-picks/twitch-lookup", { method: "POST", body: JSON.stringify({ login }) }),
  subGrants: () => request<SubGrantDto[]>("/api/admin/sub-picks/grants"),
  createSubGrant: (grant: CreateSubGrantRequest) => request<SubGrantDto>("/api/admin/sub-picks/grants", { method: "POST", body: JSON.stringify(grant) }),
  updateSubGrant: (grantId: number, grant: UpdateSubGrantRequest) =>
    request<SubGrantDto>(`/api/admin/sub-picks/grants/${grantId}`, { method: "PUT", body: JSON.stringify(grant) }),
  deleteSubGrant: (grantId: number) => request<{ deleted: boolean; voidedEntries: number }>(`/api/admin/sub-picks/grants/${grantId}`, { method: "DELETE" }),
  setSubPickForViewer: (entryId: number, gameId: number | null) =>
    request<SubEntryDto>(`/api/admin/sub-picks/entries/${entryId}/pick`, { method: "PUT", body: JSON.stringify({ gameId }) }),
  deleteSubEntry: (entryId: number) => request<{ deleted: boolean }>(`/api/admin/sub-picks/entries/${entryId}`, { method: "DELETE" }),
  subPickAudit: () => request<SubPickAuditDto[]>("/api/admin/sub-picks/audit"),
  eventSubStatus: () => request<EventSubStatusDto>("/api/admin/eventsub/status"),
  eventSubReview: () => request<EventSubReviewItemDto[]>("/api/admin/eventsub/review"),
  assignEventSubReview: (messageId: string, viewer: AssignEventSubReviewRequest) =>
    request<EventSubReviewResultDto>(`/api/admin/eventsub/review/${encodeURIComponent(messageId)}/assign`, { method: "POST", body: JSON.stringify(viewer) }),
  dismissEventSubReview: (messageId: string) =>
    request<EventSubReviewResultDto>(`/api/admin/eventsub/review/${encodeURIComponent(messageId)}/dismiss`, { method: "POST", body: "{}" }),
  retryEventSubReview: (messageId: string) =>
    request<EventSubReviewResultDto>(`/api/admin/eventsub/review/${encodeURIComponent(messageId)}/retry`, { method: "POST", body: "{}" }),
  syncEventSubSubscriptions: () => request<EventSubSyncResultDto>("/api/admin/eventsub/subscriptions", { method: "POST", body: "{}" }),
  chatStatus: () => request<ChatStatusDto>("/api/admin/chat/status"),
  createChatBotLoginLink: () => request<{ url: string; expiresAt: string }>("/api/admin/chat/bot-login-link", { method: "POST", body: "{}" }),
  sendTestChatAnnouncement: () => request<ChatAnnouncementResultDto>("/api/admin/chat/test", { method: "POST", body: "{}" }),
  retryGrantChatAnnouncement: (grantId: number) =>
    request<ChatAnnouncementResultDto>(`/api/admin/sub-picks/grants/${grantId}/announce`, { method: "POST", body: "{}" }),
  challengeRunners: () => request<ChallengeRunnerDto[]>("/api/challenge-runners"),
  createChallengeRunner: (runner: ChallengeRunnerInput) =>
    request<ChallengeRunnerDto>("/api/admin/challenge-runners", { method: "POST", body: JSON.stringify(runner) }),
  updateChallengeRunner: (id: number, runner: ChallengeRunnerInput) =>
    request<ChallengeRunnerDto>(`/api/admin/challenge-runners/${id}`, { method: "PUT", body: JSON.stringify(runner) }),
  deleteChallengeRunner: (id: number) =>
    request<{ message: string }>(`/api/admin/challenge-runners/${id}`, { method: "DELETE" }),
  refreshChallengeRunnerLogos: () =>
    request<ChallengeRunnerLogoRefreshResult>("/api/admin/challenge-runners/refresh-logos", { method: "POST", body: "{}" }),
  refreshTwitchStreamStats: () =>
    request<TwitchStreamSyncResult>("/api/admin/update-twitch-stream-stats", { method: "POST", body: "{}" }),
  refreshCovers: () => request<CoverRefreshResult>("/api/admin/update-cover-images", { method: "POST", body: "{}" }),
  refreshCoversWithProgress: (onProgress: (progress: CoverRefreshProgress) => void) => refreshCoversWithProgress(onProgress),
  refreshHowLongToBeat: () => request<HowLongToBeatRefreshResult>("/api/admin/update-howlongtobeat", { method: "POST", body: "{}" }),
  refreshHowLongToBeatWithProgress: (onProgress: (progress: HowLongToBeatRefreshProgress) => void) =>
    refreshHowLongToBeatWithProgress(onProgress)
};

function gamesUrl(title?: string) {
  if (!title) {
    return "/api/games";
  }
  return `/api/games?title=${encodeURIComponent(title)}`;
}

async function refreshCoversWithProgress(onProgress: (progress: CoverRefreshProgress) => void): Promise<CoverRefreshResult> {
  return streamNdjson<CoverRefreshProgress, CoverRefreshResult>(
    "/api/admin/update-cover-images/stream",
    onProgress,
    async () => {
      const result = await api.refreshCovers();
      onProgress({ ...result, processed: result.total, status: "completed" });
      return result;
    },
    "Cover image update did not complete"
  );
}

async function refreshHowLongToBeatWithProgress(
  onProgress: (progress: HowLongToBeatRefreshProgress) => void
): Promise<HowLongToBeatRefreshResult> {
  return streamNdjson<HowLongToBeatRefreshProgress, HowLongToBeatRefreshResult>(
    "/api/admin/update-howlongtobeat/stream",
    onProgress,
    async () => {
      const result = await api.refreshHowLongToBeat();
      onProgress({ ...result, processed: result.total, status: "completed" });
      return result;
    },
    "HowLongToBeat update did not complete"
  );
}

async function streamNdjson<TProgress, TResult>(
  url: string,
  onProgress: (progress: TProgress) => void,
  runFallback: () => Promise<TResult>,
  incompleteMessage: string
): Promise<TResult> {
  const response = await fetch(url, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: "{}"
  });

  if (!response.ok) {
    throw await apiError(response);
  }

  if (!response.body) {
    return runFallback();
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let complete: TResult | null = null;

  for (;;) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      complete = readNdjsonEvent<TProgress, TResult>(line, onProgress) ?? complete;
    }

    if (done) {
      break;
    }
  }

  if (!complete) {
    throw new Error(incompleteMessage);
  }
  return complete;
}

function readNdjsonEvent<TProgress, TResult>(line: string, onProgress: (progress: TProgress) => void): TResult | null {
  if (!line.trim()) {
    return null;
  }
  const event = JSON.parse(line) as NdjsonStreamEvent<TProgress, TResult>;
  if (event.type === "progress") {
    onProgress(event);
    return null;
  }
  if (event.type === "complete") {
    return event;
  }
  throw new Error(event.message);
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly subDraw: SubDrawDueDto | null
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function subDrawDueFrom(error: unknown): SubDrawDueDto | null {
  return error instanceof ApiError && error.code === subDrawDueErrorCode ? error.subDraw : null;
}

async function apiError(response: Response): Promise<ApiError> {
  const fallback = response.statusText || statusMessage(response.status);
  try {
    const body = (await response.json()) as { message?: string; error?: string; errors?: string[]; code?: string; subDraw?: SubDrawDueDto };
    return new ApiError(body.message ?? body.error ?? body.errors?.[0] ?? fallback, response.status, body.code ?? null, body.subDraw ?? null);
  } catch {
    return new ApiError(fallback, response.status, null, null);
  }
}
