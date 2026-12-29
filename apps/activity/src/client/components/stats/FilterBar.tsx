import { useSearchParams } from '@solidjs/router'
import { Show } from 'solid-js'
import { GAME_MODE_CHOICES, getLeaders, redDeathLeaders } from '@civup/game'
import { t } from '../../client/i18n'
import { searchValue } from '../../client/public-data'
import { Dropdown } from '../ui/Dropdown'
import { Menu } from '../ui/Menu'
import { Tabs } from '../ui/Tabs'
import { TextInput } from '../ui/TextInput'
import { LineupFilters } from './LineupFilter'
import './stats.css'

/**
 * Mode and play type as segments, season and leader as selects, rarer filters under "More filters". With `lineup`
 * (the player whose matches these are), "With" and "Against" choose teammates and opponents. Everything lives in the URL.
 */
export function FilterBar(props: { leader?: boolean; more?: boolean; lineup?: string }) {
  const [search, setSearch] = useSearchParams()
  const update = (patch: Record<string, string | undefined>) => setSearch({ ...patch, cursor: undefined })
  const season = () => searchValue(search, 'season', 'current')
  const seasonNumber = () => (/^\d+$/.test(season()) ? season() : '')
  const extraFilters = () =>
    [seasonNumber(), searchValue(search, 'from'), searchValue(search, 'to')].filter(Boolean).length
  return (
    <div class="cu-filter-bar">
      <Tabs
        ariaLabel={t('mode')}
        value={searchValue(search, 'mode', 'all')}
        options={[
          { value: 'all', label: t('stats_all'), ariaLabel: t('all_modes') },
          ...GAME_MODE_CHOICES.map(mode => ({ value: mode.value as string, label: mode.name })),
        ]}
        onChange={value => update({ mode: value === 'all' ? undefined : value })}
      />
      <Tabs
        ariaLabel={t('stats_play_type')}
        value={searchValue(search, 'playType', 'all')}
        options={[
          { value: 'all', label: t('stats_all'), ariaLabel: t('stats_all_play_types') },
          { value: 'normal', label: t('stats_normal') },
          { value: 'ranked', label: t('stats_ranked') },
        ]}
        onChange={value => update({ playType: value === 'all' ? undefined : value })}
      />
      <Dropdown
        class="cu-filter-select"
        ariaLabel={t('stats_season')}
        tone="neutral"
        value={seasonNumber() ? 'number' : season()}
        options={[
          { value: 'current', label: t('stats_current_season') },
          { value: 'all', label: t('stats_all_time') },
          ...(seasonNumber() ? [{ value: 'number', label: `${t('stats_season')} ${seasonNumber()}` }] : []),
        ]}
        onChange={value => {
          if (value !== 'number') update({ season: value === 'current' ? undefined : value })
        }}
      />
      <Show when={props.leader}>
        <Dropdown
          class="cu-filter-select cu-filter-leader"
          ariaLabel={t('leaders')}
          tone="neutral"
          value={searchValue(search, 'leaderId')}
          options={[
            { value: '', label: t('stats_all_leaders') },
            ...[...getLeaders(), ...redDeathLeaders]
              .map(leader => ({ value: leader.id, label: leader.name }))
              .sort((a, b) => a.label.localeCompare(b.label)),
          ]}
          onChange={value => update({ leaderId: value || undefined })}
        />
      </Show>
      <Show when={props.more}>
        <Menu
          label={extraFilters() ? `${t('stats_more_filters')} (${extraFilters()})` : t('stats_more_filters')}
          icon={<span class="i-ph:sliders-horizontal" aria-hidden="true" />}
          content={() => (
            <div class="cu-more-filters">
              <label class="civup-field">
                <span class="civup-field-label">{t('stats_season_number')}</span>
                <TextInput
                  type="number"
                  min="1"
                  max="9999"
                  value={seasonNumber()}
                  onChange={event => {
                    const value = event.currentTarget.value
                    if (!value) update({ season: undefined })
                    else if (/^[1-9]\d{0,3}$/.test(value)) update({ season: value })
                  }}
                />
              </label>
              <label class="civup-field">
                <span class="civup-field-label">{t('stats_from')}</span>
                <TextInput
                  type="date"
                  value={searchValue(search, 'from')}
                  max={searchValue(search, 'to') || undefined}
                  onChange={event => update({ from: event.currentTarget.value || undefined })}
                />
              </label>
              <label class="civup-field">
                <span class="civup-field-label">{t('stats_to')}</span>
                <TextInput
                  type="date"
                  value={searchValue(search, 'to')}
                  min={searchValue(search, 'from') || undefined}
                  onChange={event => update({ to: event.currentTarget.value || undefined })}
                />
              </label>
            </div>
          )}
        />
      </Show>
      <Show when={props.lineup}>
        {playerId => (
          <div class="cu-filter-lineup">
            <LineupFilters playerId={playerId()} />
          </div>
        )}
      </Show>
    </div>
  )
}
