import type { CompetitiveTier, DraftState, GameMode, LeaderDataVersion } from '@civup/game'
import type { PlayerRating, RatingSkill } from '@civup/rating'
import type { LobbyJoinEligibilitySnapshot, LobbySnapshot, RankedRoleOptionSnapshot } from '~/client/stores'
import {
  getDefaultLeaderPoolSize,
  getMaxLeaderPoolSize,
  getMinimumLeaderPoolSize,
  inferGameMode,
  MAX_LEADER_POOL_SIZE,
  slotToTeamIndex,
  teamCount,
  toBalanceLeaderboardMode,
  toLeaderboardMode,
} from '@civup/game'
import {
  calculatePublicRatingTransition,
  calculateRatings,
  createRating,
  forecastPlacementTeams,
  hybridTeamWinChances,
  newcomerRating,
  predictWinProbabilities,
  publicRatingPresentation,
  publicRatingTarget,
  sharedSkill,
} from '@civup/rating'
import { t } from '~/client/client/i18n'

export const MAX_TIMER_MINUTES = 30
export const MAX_LEADER_POOL_INPUT = MAX_LEADER_POOL_SIZE

export type LobbyModeValue = GameMode

export interface PlayerRow {
  key: string
  slot: number
  name: string
  playerId: string | null
  avatarUrl: string | null
  team: number | null
  isHost: boolean
  empty: boolean
  pendingSelf: boolean
  balanceRating: NonNullable<LobbySnapshot['entries'][number]>['balanceRating'] | null
  rankedRole: NonNullable<LobbySnapshot['entries'][number]>['rankedRole'] | null
}

export interface DraftTimerConfig {
  banTimerSeconds: number | null
  pickTimerSeconds: number | null
}

export interface MinRoleMismatchDetail {
  playerName: string
  roleLabel: string
  roleColor: string | null
}

export interface RankRoleSetDetail {
  boundLabel: string
  roleLabel: string
  roleColor: string | null
}

interface LobbyBalancePlayer {
  playerId: string
  mu: number
  sigma: number
  gamesPlayed: number
  seasonGames?: number
  skill: RatingSkill
}

export interface LobbyBalanceTeamSummary {
  team: number
  playerCount: number
  probability: number
  uncertainty: number
  /** The viewer's RP change if this team wins. Only for a seated viewer in a two-team lobby while RP is visible. */
  projectedWinDelta: number | null
}

export interface LobbyBalanceSummary {
  teams: LobbyBalanceTeamSummary[]
}

export type OptimisticLobbyAction =
  | {
      kind: 'place-self'
      targetSlot: number
      baseRevision: number
      expiresAt: number
    }
  | {
      kind: 'remove-self'
      baseRevision: number
      expiresAt: number
    }
  | {
      kind: 'move-player'
      playerId: string
      targetSlot: number
      baseRevision: number
      expiresAt: number
    }
  | {
      kind: 'remove-player'
      playerId: string
      baseRevision: number
      expiresAt: number
    }

export type PendingOptimisticLobbyAction =
  | {
      kind: 'place-self'
      targetSlot: number
    }
  | {
      kind: 'remove-self'
    }
  | {
      kind: 'move-player'
      playerId: string
      targetSlot: number
    }
  | {
      kind: 'remove-player'
      playerId: string
    }

export function hasViewerPlacement(lobby: LobbySnapshot, id: string) {
  const placement = lobby.placement
  return (
    !!placement &&
    (placement.viewerIncluded ||
      placement.statesByPlayerId[id] != null ||
      placement.modeStatesByPlayerId?.[id] != null ||
      lobby.entries.some(entry => entry?.playerId === id))
  )
}

export function buildLobbyBalanceSummary(
  lobby: LobbySnapshot | null,
  currentUserId: string | null = null,
  previewSlot: number | null = null,
): LobbyBalanceSummary | null {
  if (!lobby) return null

  const mode = inferGameMode(lobby.mode)
  const ratingScope = toBalanceLeaderboardMode(mode, { redDeath: lobby.draftConfig.redDeath })
  if (mode === 'ffa' || !ratingScope) return null
  const redDeath = ratingScope === 'red-death'

  const placement = redDeath ? undefined : lobby.placement
  // The report treats legacy lobbies without a settings agreement as ranked.
  const playType = lobby.draftConfig.gameSettings?.playType ?? 'ranked'
  const ratedScope =
    playType === 'ranked' && !lobby.tournament && lobby.rankedAvailable !== false
      ? toLeaderboardMode(mode, lobby.draftConfig)
      : null
  if (placement) {
    const teams = Array.from({ length: teamCount(mode, lobby.targetSize) }, (): string[] => [])
    const preview = previewSlot != null && lobby.entries[previewSlot] === null ? currentUserId : null
    for (const [slot, entry] of lobby.entries.entries()) {
      if (entry?.playerId === preview) continue
      const id = slot === previewSlot && preview ? preview : entry?.playerId
      const team = slotToTeamIndex(mode, slot, lobby.targetSize)
      if (id && team != null) teams[team]!.push(id)
    }
    if (teams.filter(team => team.length).length < 2) return null
    const { chances, deltas } = forecastPlacementTeams(
      placement,
      teams.map(team => team.sort()),
      ratedScope && (!preview || hasViewerPlacement(lobby, preview)) ? currentUserId : null,
    )
    return {
      teams: teams.map((players, team) => ({
        team,
        playerCount: players.length,
        probability: chances[team]!,
        uncertainty: 0,
        projectedWinDelta: deltas?.[team] ?? null,
      })),
    }
  }
  const playersByTeam = new Map<number, LobbyBalancePlayer[]>()
  for (let slot = 0; slot < lobby.entries.length; slot++) {
    const entry = lobby.entries[slot]
    if (!entry) continue

    const team = slotToTeamIndex(mode, slot, lobby.targetSize)
    if (team == null) continue

    const balanceRating = entry.balanceRating ?? { ...createRating(entry.playerId), gamesPlayed: 0 }

    const teamPlayers = playersByTeam.get(team) ?? []
    teamPlayers.push({
      playerId: entry.playerId,
      mu: balanceRating.mu,
      sigma: balanceRating.sigma,
      gamesPlayed: balanceRating.gamesPlayed,
      seasonGames: entry.balanceRating?.seasonGames,
      skill: entry.balanceRating?.skill ?? sharedSkill(),
    })
    playersByTeam.set(team, teamPlayers)
  }

  const activeTeams = [...playersByTeam.entries()]
    .filter(([, players]) => players.length > 0)
    .sort((left, right) => left[0] - right[0])
  if (activeTeams.length < 2) return null

  const teams = activeTeams.map(([, players]) => players)
  const probabilities = predictTeamProbabilities(teams, redDeath)
  if (!probabilities) return null
  const viewerRating = currentUserId
    ? lobby.entries.find(entry => entry?.playerId === currentUserId)?.balanceRating
    : undefined

  return {
    teams: activeTeams.map(([team, players], index) => {
      const probability = probabilities[index] ?? 0
      return {
        team,
        playerCount: players.length,
        probability,
        uncertainty: estimateProbabilityUncertainty(teams, index, probability, redDeath),
        projectedWinDelta:
          ratedScope && currentUserId && viewerRating?.publicRating != null
            ? projectRatingChangeIfWon(lobby, ratedScope, teams, index, currentUserId, viewerRating.publicRating)
            : null,
      }
    }),
  }
}

/** The same RP change a report would save for the viewer if the given team won. */
function projectRatingChangeIfWon(
  lobby: LobbySnapshot,
  scope: string,
  teams: LobbyBalancePlayer[][],
  winningTeamIndex: number,
  viewerId: string,
  viewerPublicRating: number,
): number | null {
  const rules = lobby.ratingRules
  if (teams.length !== 2 || rules?.publicRating?.calibration.scope !== scope) return null
  const { formulaVersion, offset, calibration } = rules.publicRating
  try {
    // A season seed is an existing rating even before the player has played a game.
    const toInput = (player: LobbyBalancePlayer) =>
      player.gamesPlayed > 0 || player.seasonGames != null
        ? player
        : { ...newcomerRating(player.playerId, scope, rules.ratingPolicy), gamesPlayed: 0 }
    const ordered = [teams[winningTeamIndex] ?? [], teams[winningTeamIndex === 0 ? 1 : 0] ?? []]
    const update = calculateRatings(
      { type: 'team', teams: ordered.map(players => ({ players: players.map(toInput) })) },
      { policy: rules.ratingPolicy },
    ).find(candidate => candidate.playerId === viewerId)
    if (!update) return null
    const transition = calculatePublicRatingTransition({
      formulaVersion,
      priorRating: viewerPublicRating,
      hiddenMuBefore: update.before.mu,
      hiddenMuAfterRaw: update.after.mu,
      hiddenSigmaBefore: update.before.sigma,
      targetRating: Math.max(0, publicRatingTarget(update.after.mu - 0.75 * update.after.sigma, calibration) + offset),
      sourceWeight: 1,
    })
    return publicRatingPresentation(transition.before, transition.after).delta
  } catch {
    return null
  }
}

function predictTeamProbabilities(teams: LobbyBalancePlayer[][], redDeath: boolean): number[] | null {
  try {
    const probabilities = redDeath
      ? predictWinProbabilities(teams satisfies PlayerRating[][])
      : hybridTeamWinChances(teams.map(team => team.map(player => player.skill)))
    if (probabilities.length !== teams.length) return null
    if (probabilities.some(probability => typeof probability !== 'number' || !Number.isFinite(probability))) return null
    return probabilities.map(probability => Math.max(0, Math.min(1, probability)))
  } catch {
    return null
  }
}

function estimateProbabilityUncertainty(
  teams: LobbyBalancePlayer[][],
  focusTeam: number,
  baseProbability: number,
  redDeath: boolean,
): number {
  // Use a one-sigma matchup shift instead of moving every player by full sigma.
  const playerUncertainties = teams.map(team => team.map(player => getPlayerPredictionUncertainty(player, redDeath)))
  const combinedUncertainty = Math.sqrt(
    playerUncertainties.reduce(
      (total, team) => total + team.reduce((teamTotal, uncertainty) => teamTotal + uncertainty * uncertainty, 0),
      0,
    ),
  )
  if (combinedUncertainty <= 0) return 0

  const optimistic = predictTeamProbabilities(
    adjustTeamRatings(teams, playerUncertainties, combinedUncertainty, focusTeam, 1),
    redDeath,
  )
  const pessimistic = predictTeamProbabilities(
    adjustTeamRatings(teams, playerUncertainties, combinedUncertainty, focusTeam, -1),
    redDeath,
  )
  if (!optimistic || !pessimistic) return 0

  const optimisticProbability = optimistic[focusTeam] ?? baseProbability
  const pessimisticProbability = pessimistic[focusTeam] ?? baseProbability
  return Math.max(Math.abs(baseProbability - optimisticProbability), Math.abs(baseProbability - pessimisticProbability))
}

function getPlayerPredictionUncertainty(player: LobbyBalancePlayer, redDeath: boolean): number {
  const deviation = redDeath ? player.sigma : Math.sqrt(player.skill.variance)
  return deviation / Math.sqrt(Math.max(0, player.gamesPlayed) + 1)
}

function adjustTeamRatings(
  teams: LobbyBalancePlayer[][],
  playerUncertainties: number[][],
  combinedUncertainty: number,
  focusTeam: number,
  direction: 1 | -1,
): LobbyBalancePlayer[][] {
  return teams.map((team, teamIndex) =>
    team.map((player, playerIndex) => {
      const playerUncertainty = playerUncertainties[teamIndex]?.[playerIndex] ?? 0
      const shift = (playerUncertainty * playerUncertainty) / combinedUncertainty
      const signedShift = (teamIndex === focusTeam ? direction : -direction) * shift
      return {
        ...player,
        mu: player.mu + signedShift,
        skill: { mean: player.skill.mean + signedShift, variance: player.skill.variance },
      }
    }),
  )
}

export function resolveOptimisticLobbyPlacementAction(
  lobby: LobbySnapshot | null,
  currentUserId: string | null,
  movingPlayerId: string | null,
  targetSlot: number,
  isHostUser: boolean,
): PendingOptimisticLobbyAction | null {
  if (!lobby || !currentUserId || !movingPlayerId) return null
  if (targetSlot < 0 || targetSlot >= lobby.entries.length) return null

  if (movingPlayerId === currentUserId) {
    // A viewer who is still joining gets the intent too, so their latest pick shows once the join lands.
    const currentUserSlot = lobby.entries.findIndex(entry => entry?.playerId === currentUserId)
    if (currentUserSlot === targetSlot) return null
    return { kind: 'place-self', targetSlot }
  }

  if (!isHostUser) return null
  return { kind: 'move-player', playerId: movingPlayerId, targetSlot }
}

export function getTimerConfigFromDraft(state: DraftState | null): DraftTimerConfig {
  if (!state) return { banTimerSeconds: null, pickTimerSeconds: null }

  const banTimer = state.steps.find(step => step.action === 'ban')?.timer ?? null
  const pickTimer = state.steps.find(step => step.action === 'pick')?.timer ?? null
  return { banTimerSeconds: banTimer, pickTimerSeconds: pickTimer }
}

export function timerSecondsToMinutesInput(timerSeconds: number | null): string {
  if (timerSeconds == null) return ''
  return formatTimerMinutesInput(timerSeconds)
}

export function timerSecondsToMinutesPlaceholder(timerSeconds: number | null): string {
  if (timerSeconds == null) return ''
  return formatTimerMinutesInput(timerSeconds)
}

export function parseTimerMinutesInput(value: string): number | null | undefined {
  const trimmed = value.trim()
  if (!trimmed) return null

  const numeric = Number(trimmed)
  if (!Number.isFinite(numeric)) return undefined
  if (numeric < 0 || numeric > MAX_TIMER_MINUTES) return undefined
  return numeric
}

export function formatTimerValue(timerSeconds: number | null, defaultTimerSeconds: number | null = null): string {
  if (timerSeconds == null && defaultTimerSeconds != null) return formatTimerDuration(defaultTimerSeconds)
  if (timerSeconds == null) return t('draft_setup_server_default')
  return formatTimerDuration(timerSeconds)
}

function formatTimerMinutesInput(timerSeconds: number): string {
  return trimTrailingZeros((timerSeconds / 60).toFixed(3))
}

function formatTimerDuration(timerSeconds: number): string {
  if (timerSeconds === 0) return t('draft_setup_unlimited')
  if (timerSeconds < 60)
    return timerSeconds === 1 ? t('draft_setup_second') : t('draft_setup_seconds', { count: timerSeconds })
  const minutes = timerSeconds / 60
  if (Number.isInteger(minutes))
    return minutes === 1 ? t('draft_setup_minute') : t('draft_setup_minutes', { count: minutes })
  return t('draft_setup_minutes', { count: trimTrailingZeros(minutes.toFixed(2)) })
}

function trimTrailingZeros(value: string): string {
  return value.replace(/(?:\.0+|(\.\d*?[1-9])0+)$/, '$1')
}

export function leaderPoolSizeToInput(leaderPoolSize: number | null): string {
  if (leaderPoolSize == null) return ''
  return String(leaderPoolSize)
}

export function leaderPoolSizePlaceholder(mode: GameMode, playerCount: number, targetSize?: number): string {
  return String(getDefaultLeaderPoolSize(mode, resolveLeaderPoolDefaultPlayerCount(mode, playerCount, targetSize)))
}

export function getLeaderPoolSizeMinimum(mode: GameMode, playerCount: number, banCount?: number): number {
  return getMinimumLeaderPoolSize(mode, playerCount, banCount)
}

export function getLeaderPoolSizeMaximum(version: LeaderDataVersion): number {
  return getMaxLeaderPoolSize(version)
}

export function supportsBlindBansControl(
  mode: GameMode,
  options: { redDeath?: boolean; targetSize?: number } = {},
): boolean {
  if (options.redDeath) return false
  if (mode === '2v2') return options.targetSize === 4
  return true
}

export function parseLeaderPoolSizeInput(
  value: string,
  minimum: number,
  maximum: number = MAX_LEADER_POOL_INPUT,
): number | null | undefined {
  const trimmed = value.trim()
  if (!trimmed) return null

  const numeric = Number(trimmed)
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) return undefined
  if (numeric < minimum || numeric > maximum) return undefined
  return numeric
}

export function formatLeaderPoolValue(
  leaderPoolSize: number | null,
  mode: GameMode,
  playerCount: number,
  targetSize?: number,
): string {
  return String(
    leaderPoolSize ??
      getDefaultLeaderPoolSize(mode, resolveLeaderPoolDefaultPlayerCount(mode, playerCount, targetSize)),
  )
}

function resolveLeaderPoolDefaultPlayerCount(mode: GameMode, playerCount: number, targetSize?: number): number {
  if (typeof targetSize === 'number' && Number.isFinite(targetSize) && targetSize > 0) return targetSize
  return playerCount
}

export function normalizeLobbyRankRoleValue(value: string): CompetitiveTier | null {
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function findRankedRoleOptionByTier(
  options: RankedRoleOptionSnapshot[],
  tier: CompetitiveTier,
): RankedRoleOptionSnapshot | null {
  return options.find(option => option.tier === tier) ?? null
}

export function formatLobbyMinRole(minRole: CompetitiveTier | null, options: RankedRoleOptionSnapshot[]): string {
  if (!minRole) return t('draft_setup_anyone')
  return findRankedRoleOptionByTier(options, minRole)?.label ?? t('stats_unranked')
}

export function formatLobbyMaxRole(maxRole: CompetitiveTier | null, options: RankedRoleOptionSnapshot[]): string {
  if (!maxRole) return t('draft_setup_anyone')
  return findRankedRoleOptionByTier(options, maxRole)?.label ?? t('stats_unranked')
}

export function buildRolePillStyle(color: string | null): Record<string, string> {
  if (!color) {
    return {
      'color': 'rgb(229,229,229)',
      'background-color': 'rgba(255,255,255,0.06)',
      'border-color': 'rgba(255,255,255,0.22)',
    }
  }

  const normalized = normalizeHexColor(color)
  if (!normalized) {
    return {
      color,
      'background-color': 'rgba(255,255,255,0.06)',
      'border-color': 'rgba(255,255,255,0.22)',
    }
  }

  return {
    'color': normalized,
    'background-color': `${normalized}1F`,
    'border-color': `${normalized}66`,
  }
}

function normalizeHexColor(color: string): string | null {
  const trimmed = color.trim()
  if (!/^#[0-9A-F]{6}$/i.test(trimmed)) return null
  return trimmed.toUpperCase()
}

export function applyOptimisticLobbyAction(
  lobby: LobbySnapshot | null,
  action: OptimisticLobbyAction | null,
  currentUserId: string | null,
  currentUserDisplayName: string | null,
  currentUserAvatarUrl: string | null,
): LobbySnapshot | null {
  if (!lobby || !action || !currentUserId) return lobby
  if (Date.now() > action.expiresAt || lobby.status !== 'open') return lobby

  const entries = [...lobby.entries]

  const movePlayer = (playerId: string, targetSlot: number): boolean => {
    if (targetSlot < 0 || targetSlot >= entries.length) return false
    const sourceSlot = entries.findIndex(entry => entry?.playerId === playerId)
    if (sourceSlot === targetSlot) return false
    const targetEntry = entries[targetSlot]

    if (sourceSlot < 0) {
      if (targetEntry && targetEntry.playerId !== playerId) return false
      entries[targetSlot] = {
        playerId,
        displayName:
          typeof currentUserDisplayName === 'string' && currentUserDisplayName.trim().length > 0
            ? currentUserDisplayName
            : t('draft_setup_you'),
        avatarUrl: currentUserAvatarUrl || null,
      }
      return true
    }

    const sourceEntry = entries[sourceSlot]
    if (!sourceEntry) return false
    entries[sourceSlot] = targetEntry ?? null
    entries[targetSlot] = sourceEntry
    return true
  }

  const removePlayer = (playerId: string): boolean => {
    const sourceSlot = entries.findIndex(entry => entry?.playerId === playerId)
    if (sourceSlot < 0) return false
    entries[sourceSlot] = null
    return true
  }

  const changed = (() => {
    switch (action.kind) {
      case 'place-self':
        return movePlayer(currentUserId, action.targetSlot)
      case 'remove-self':
        return removePlayer(currentUserId)
      case 'move-player':
        return movePlayer(action.playerId, action.targetSlot)
      case 'remove-player':
        return removePlayer(action.playerId)
      default:
        return false
    }
  })()

  if (!changed) return lobby

  let hasPlayerDiff = false
  for (let i = 0; i < entries.length; i++) {
    const before = lobby.entries[i]?.playerId ?? null
    const after = entries[i]?.playerId ?? null
    if (before !== after) {
      hasPlayerDiff = true
      break
    }
  }
  if (!hasPlayerDiff) return lobby

  return { ...lobby, entries }
}

/** A seat change the page shows before the server confirms it. */
export type LobbySeatIntent = PendingOptimisticLobbyAction | { kind: 'transfer-host'; playerId: string }

/** The lobby as it will look once the given seat changes and seat count are saved. */
export function applyLobbyIntents(
  lobby: LobbySnapshot | null,
  intents: readonly LobbySeatIntent[],
  targetSize: number | undefined,
  currentUserId: string | null,
  currentUserDisplayName: string | null,
  currentUserAvatarUrl: string | null,
): LobbySnapshot | null {
  if (!lobby || lobby.status !== 'open') return lobby
  let result = lobby
  if (targetSize != null && targetSize !== lobby.targetSize && targetSize > 0) {
    result = {
      ...result,
      targetSize,
      entries: Array.from({ length: targetSize }, (_, slot) => result.entries[slot] ?? null),
    }
  }
  for (const intent of intents) {
    if (intent.kind === 'transfer-host') {
      if (result.hostId !== intent.playerId && result.entries.some(entry => entry?.playerId === intent.playerId))
        result = { ...result, hostId: intent.playerId }
      continue
    }
    // Until the lobby lists the viewer, the pending join seat shows where they are going.
    if (intent.kind === 'place-self' && !result.entries.some(entry => entry?.playerId === currentUserId)) continue
    result =
      applyOptimisticLobbyAction(
        result,
        { ...intent, baseRevision: result.revision, expiresAt: Number.POSITIVE_INFINITY },
        currentUserId,
        currentUserDisplayName,
        currentUserAvatarUrl,
      ) ?? result
  }
  return result
}

export function resolvePendingJoinGhostSlot(
  lobby: LobbySnapshot | null,
  currentUserId: string | null,
  pendingJoinActive: boolean,
  joinEligibility: LobbyJoinEligibilitySnapshot | null | undefined,
  preferredSlot: number | null = null,
): number | null {
  if (!lobby || !currentUserId || !pendingJoinActive) return null
  if (!joinEligibility?.canJoin) return null
  if (lobby.entries.some(entry => entry?.playerId === currentUserId)) return null

  const pendingSlot = preferredSlot ?? joinEligibility.pendingSlot
  if (pendingSlot == null || !Number.isInteger(pendingSlot)) return null
  if (pendingSlot < 0 || pendingSlot >= lobby.entries.length) return null
  if (lobby.entries[pendingSlot] != null) return null
  return pendingSlot
}
